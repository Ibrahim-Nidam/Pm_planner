-- 024_pm_edit_and_lead_actions.sql
--  1) Traceability: who OPENED (started) / CLOSED (ended) / EDITED a PM.
--     Columns keep a name snapshot so the label survives account deletion
--     (technicians cannot read other profiles through RLS anyway).
--  2) The team lead may OPEN (start) a scheduled PM for the assigned technician
--     and CLOSE (end) an in-progress one — same validation as the technician,
--     only the identity check changes. *_lead flags drive the violet "done by
--     the team lead" colour in the UI (schedule pill, status badge, PM page).
--  3) A SUBMITTED (completed) PM can be corrected by its technician or by the
--     team lead: notes, parts and tour count, through save_pm_edits, which
--     records edited_by / edited_by_name / edited_at.

do $$
begin
  if to_regclass('public.pm_tasks') is null then
    raise exception 'SAFETY STOP (no changes made): public.pm_tasks does not exist in this database. You are most likely in the WRONG Supabase project — the app uses project ref hrryibuugdovqlbiyejl (see js/config.js). Pick the correct project in the dashboard, then run docs/DB_CHECK.sql to confirm before running any migration.';
  end if;
  if to_regclass('public.machine_rotation_grease') is null then
    raise exception 'SAFETY STOP (no changes made): public.machine_rotation_grease not found. Run 018_maintenance_tracking.sql first, then 024_pm_edit_and_lead_actions.sql.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1) Traceability columns
-- ---------------------------------------------------------------------------
alter table public.pm_tasks
  add column if not exists started_by       uuid references public.profiles(id),
  add column if not exists started_by_name  text,
  add column if not exists started_by_lead  boolean not null default false,
  add column if not exists ended_by         uuid references public.profiles(id),
  add column if not exists ended_by_name    text,
  add column if not exists ended_by_lead    boolean not null default false,
  add column if not exists edited_by        uuid references public.profiles(id),
  add column if not exists edited_by_name   text,
  add column if not exists edited_at        timestamptz;

-- Historical rows: the assigned technician is the only person who could have
-- started/finished them, so backfill his name. Flags stay false (nobody knows
-- better) — old PMs keep their normal colour.
update public.pm_tasks
   set started_by = technician_id,
       started_by_name = coalesce(started_by_name, technician_name_snapshot)
 where status <> 'scheduled' and started_by is null and technician_id is not null;

update public.pm_tasks
   set ended_by = technician_id,
       ended_by_name = coalesce(ended_by_name, technician_name_snapshot)
 where status = 'completed' and ended_by is null and technician_id is not null;

-- ---------------------------------------------------------------------------
-- 2) start_pm: technician starts his own PM, team lead opens it for him
-- ---------------------------------------------------------------------------
create or replace function public.start_pm(p_task_id uuid, p_postpone_reason text default null)
returns public.pm_tasks
language plpgsql security definer set search_path = public as $$
declare
  t public.pm_tasks;
  as_lead boolean := public.is_lead();
  actor_name text;
begin
  select * into t from public.pm_tasks where id = p_task_id for update;
  if not found then raise exception 'Task not found'; end if;
  if not public.is_active_user() then raise exception 'Not allowed'; end if;

  if as_lead then
    if t.technician_id is null then
      raise exception 'This PM has no assigned technician to open it for';
    end if;
  elsif t.technician_id <> auth.uid() then
    raise exception 'Not allowed';
  end if;

  if not exists (
    select 1 from public.schedule_months
    where id = t.month_id and status = 'approved'
  ) then
    raise exception 'Schedule not approved yet';
  end if;
  if t.status <> 'scheduled' then raise exception 'Task already started or completed'; end if;

  -- One PM in progress per TECHNICIAN (not per viewer): a team lead opening a
  -- PM for someone must not stack a second one on a technician already working.
  if exists (
    select 1 from public.pm_tasks
    where technician_id = t.technician_id and status = 'in_progress'
  ) then
    if as_lead then
      raise exception 'That technician already has a PM in progress';
    end if;
    raise exception 'Finish your current PM before starting another';
  end if;

  select full_name into actor_name from public.profiles where id = auth.uid();

  -- Deliberately no date check: overdue PMs can be executed late. The original
  -- scheduled_date / latest_allowed_date stay untouched so the team lead can
  -- still see when the PM was planned.
  update public.pm_tasks
     set status = 'in_progress',
         started_at = now(),
         started_by = auth.uid(),
         started_by_name = actor_name,
         started_by_lead = as_lead,
         postponed = false,
         postpone_reason = null,
         updated_at = now()
   where id = t.id
   returning * into t;

  if as_lead then
    insert into public.audit_log(actor_id, action, entity, entity_id, details)
    values (auth.uid(), 'task.open_by_lead', 'pm_task', t.id,
            jsonb_build_object('technician_id', t.technician_id,
                               'machine_id', t.machine_id,
                               'scheduled_date', t.scheduled_date));
  end if;
  return t;
end $$;

-- ---------------------------------------------------------------------------
-- 3) end_pm: technician closes his own PM, team lead closes it for him
-- ---------------------------------------------------------------------------
create or replace function public.end_pm(
  p_task_id uuid,
  p_notes text default null,
  p_parts jsonb default '[]'::jsonb,
  p_tour_count bigint default null
)
returns public.pm_tasks
language plpgsql security definer set search_path = public as $$
declare result public.pm_tasks;
declare as_lead boolean := public.is_lead();
declare current_count bigint;
declare actor_name text;
declare target_machine_id uuid;
declare target_tech_id uuid;
begin
  if p_tour_count is null then
    raise exception 'Tour count is required to complete the PM';
  end if;
  if p_tour_count < 0 then
    raise exception 'Tour count cannot be negative';
  end if;
  if p_parts is not null and jsonb_typeof(p_parts) <> 'array' then
    raise exception 'PM parts must be an array';
  end if;

  select machine_id, technician_id
    into target_machine_id, target_tech_id
    from public.pm_tasks
   where id = p_task_id
     and status = 'in_progress'
     and (technician_id = auth.uid() or as_lead)
   for update;

  if not found or not public.is_active_user() then
    raise exception 'Not allowed or PM not in progress';
  end if;

  select coalesce(current_tour_count, 0) into current_count
    from public.machine_rotation_grease
   where machine_id = target_machine_id
   for update;
  current_count := coalesce(current_count, 0);
  if p_tour_count < current_count then
    raise exception 'Tour count cannot be below the existing machine counter';
  end if;

  -- "Closed by" = whoever pressed Close; the technician snapshot stays the
  -- EXECUTING technician even when the team lead does the closing.
  select full_name into actor_name from public.profiles where id = auth.uid();

  update public.pm_tasks
     set status = 'completed', ended_at = now(),
         ended_by = auth.uid(),
         ended_by_name = actor_name,
         ended_by_lead = as_lead,
         notes = coalesce(p_notes, notes), parts = p_parts,
         tour_count = p_tour_count,
         technician_name_snapshot = coalesce(
           (select p.full_name from public.profiles p where p.id = target_tech_id),
           technician_name_snapshot), updated_at = now()
   where id = p_task_id
     and status = 'in_progress'
     and (technician_id = auth.uid() or as_lead)
   returning * into result;
  if not found then raise exception 'Not allowed or PM not in progress'; end if;

  insert into public.machine_rotation_grease(machine_id, grease_counter, updated_by)
  values (result.machine_id, 0, auth.uid())
  on conflict (machine_id) do update
    set current_tour_count = greatest(public.machine_rotation_grease.current_tour_count, p_tour_count),
        updated_by = excluded.updated_by, updated_at = now();
  update public.machine_rotation_grease
     set current_tour_count = greatest(current_tour_count, p_tour_count),
         updated_by = auth.uid(), updated_at = now()
   where machine_id = result.machine_id;

  if as_lead then
    insert into public.audit_log(actor_id, action, entity, entity_id, details)
    values (auth.uid(), 'task.close_by_lead', 'pm_task', result.id,
            jsonb_build_object('technician_id', result.technician_id,
                               'machine_id', result.machine_id));
  end if;
  return result;
end $$;

-- ---------------------------------------------------------------------------
-- 4) save_pm_edits: correct a SUBMITTED (completed) PM
--    Allowed for the technician who executed it and for the team lead.
--    Records who corrected it and when; never reopens or re-dates the PM.
-- ---------------------------------------------------------------------------
create or replace function public.save_pm_edits(
  p_task_id uuid,
  p_notes text default null,
  p_parts jsonb default null,
  p_tour_count bigint default null
)
returns public.pm_tasks
language plpgsql security definer set search_path = public as $$
declare t public.pm_tasks;
declare as_lead boolean := public.is_lead();
declare actor_name text;
declare current_count bigint;
begin
  if not public.is_active_user() then raise exception 'Not allowed'; end if;
  if p_parts is not null and jsonb_typeof(p_parts) <> 'array' then
    raise exception 'PM parts must be an array';
  end if;
  if p_tour_count is not null and p_tour_count < 0 then
    raise exception 'Tour count cannot be negative';
  end if;

  select * into t
    from public.pm_tasks
   where id = p_task_id
     and status = 'completed'
     and (technician_id = auth.uid() or as_lead)
   for update;
  if not found then
    raise exception 'Only a submitted PM can be edited, and only by its technician or a team lead';
  end if;

  select full_name into actor_name from public.profiles where id = auth.uid();

  update public.pm_tasks
     set notes        = coalesce(p_notes, notes),
         parts        = coalesce(p_parts, parts),
         tour_count   = coalesce(p_tour_count, tour_count),
         edited_by    = auth.uid(),
         edited_by_name = actor_name,
         edited_at    = now(),
         updated_at   = now()
   where id = p_task_id
   returning * into t;

  -- The machine odometer only ever moves forward (same rule as end_pm): a
  -- correction can raise it, never rewind a counter another PM already used.
  if p_tour_count is not null then
    select coalesce(current_tour_count, 0) into current_count
      from public.machine_rotation_grease
     where machine_id = t.machine_id
     for update;
    current_count := coalesce(current_count, 0);
    if p_tour_count > current_count then
      update public.machine_rotation_grease
         set current_tour_count = p_tour_count,
             updated_by = auth.uid(), updated_at = now()
       where machine_id = t.machine_id;
    end if;
  end if;

  insert into public.audit_log(actor_id, action, entity, entity_id, details)
  values (auth.uid(), case when as_lead then 'task.edit_by_lead' else 'task.edit' end,
          'pm_task', t.id,
          jsonb_build_object('technician_id', t.technician_id,
                             'machine_id', t.machine_id,
                             'tour_count', t.tour_count,
                             'by_lead', as_lead));
  return t;
end $$;

revoke all on function public.save_pm_edits(uuid, text, jsonb, bigint) from public, anon;
grant execute on function public.save_pm_edits(uuid, text, jsonb, bigint) to authenticated;
