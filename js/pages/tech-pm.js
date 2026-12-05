// Technician PM Execution Page (SPECS §10.4, §9)
import { requireRole } from '../guard.js';
import { supabase } from '../supabase-client.js';
import { fetchServerContext, initServerTimeSync, formatDateDDMMYYYY, formatTime24h, formatDurationMinutes, getServerNow } from '../time.js';
import { renderTopBar, renderStatusBadge, showToast, openPhotoLightbox, confirmAction, wasLeadHandled, renderPmTrail } from '../ui.js';
import { downloadPmDocuments } from '../pm-documents.js';
import { PART_CATALOG } from '../parts-catalog.js';

let taskId = new URLSearchParams(window.location.search).get('id');

function escapeAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function init() {
  const guard = await requireRole('any');
  if (!guard) return;
  const { profile } = guard;

  initServerTimeSync();
  const serverCtx = await fetchServerContext();

  renderTopBar(document.getElementById('top-bar'), profile, "PM Details");

  if (!taskId) {
    document.getElementById('app').innerHTML = `<div class="p-6 bg-white rounded-2xl text-rose-600 font-semibold">Error: No task ID specified.</div>`;
    return;
  }

  await renderTaskDetails(profile, serverCtx);
}

async function compressImage(file, maxSide = 1600, quality = 0.8) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let width = img.width;
      let height = img.height;
      if (width > maxSide || height > maxSide) {
        if (width > height) {
          height = Math.round((height * maxSide) / width);
          width = maxSide;
        } else {
          width = Math.round((width * maxSide) / height);
          height = maxSide;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
    };
    img.src = URL.createObjectURL(file);
  });
}

async function renderTaskDetails(profile, serverCtx, state = {}) {
  const app = document.getElementById('app');
  app.innerHTML = `<div class="p-8 text-center text-slate-500 font-medium">Loading PM task...</div>`;

  // Fetch PM task with machine and schedule month info
  const { data: task, error } = await supabase
    .from('pm_tasks')
    .select('*, machines(*), schedule_months(*)')
    .eq('id', taskId)
    .single();

  if (error || !task) {
    app.innerHTML = `<div class="p-6 bg-white rounded-2xl text-rose-600 font-semibold">Error loading task: ${error?.message || 'Task not found'}</div>`;
    return;
  }
  const { data: technician } = await supabase
    .from('profiles')
    .select('full_name')
    .eq('id', task.technician_id)
    .maybeSingle();
  const { data: rotationGrease } = await supabase
    .from('machine_rotation_grease')
    .select('grease_counter, current_tour_count')
    .eq('machine_id', task.machine_id)
    .maybeSingle();

  // Fetch photos
  const { data: photos } = await supabase
    .from('pm_photos')
    .select('*')
    .eq('pm_task_id', task.id);

  // Generate signed URLs for photos
  const photoUrls = [];
  if (photos && photos.length > 0) {
    for (const photo of photos) {
      const { data: signedData } = await supabase.storage
        .from('pm-photos')
        .createSignedUrl(photo.storage_path, 3600);
      if (signedData?.signedUrl) {
        photoUrls.push({ id: photo.id, path: photo.storage_path, url: signedData.signedUrl });
      }
    }
  }

  const isTechnician = profile.role === 'technician';
  const isTeamLead = profile.role === 'team_lead';
  const isOwner = task.technician_id === profile.id;
  const isApproved = task.schedule_months?.status === 'approved';
  // A PM the team lead opened and/or closed carries a unique violet colour
  // everywhere so it is obvious he performed the action (SPECS §3).
  const leadHandled = wasLeadHandled(task);
  // A SUBMITTED (completed) PM can be corrected by the technician who executed
  // it or by the team lead: notes, parts and tour count only (SPECS §9).
  const canEditSubmitted = task.status === 'completed' && (isOwner || isTeamLead);
  const editMode = Boolean(state.editMode) && canEditSubmitted;
  // Fill-in rights: while the PM runs (owner or the lead who opened it for him)
  // and while a submitted PM is being corrected.
  const canFillIn = (task.status === 'in_progress' && (isOwner || isTeamLead)) || editMode;
  // Overdue = scheduled day passed and the PM was never started. It stays startable;
  // the badge only signals the lateness to the technician and the team lead.
  const serverNow = getServerNow();
  const todayStr = `${serverNow.getFullYear()}-${String(serverNow.getMonth() + 1).padStart(2, '0')}-${String(serverNow.getDate()).padStart(2, '0')}`;
  const isOverdue = task.status === 'scheduled' && task.scheduled_date < todayStr;
  // Whether this viewer is allowed to even see the Start button. Role and
  // ownership are identity gates, not task gates: showing a dead button to a
  // team lead (or to the wrong technician) reads as "the app is broken", so
  // those two cases get an explanatory card instead of a disabled button.
  // The team lead is always allowed to try: he opens PMs for technicians.
  const canAttemptStart = isTeamLead || (isTechnician && isOwner);
  const assignedTechName = technician?.full_name || null;
  // Validation flags for Start Button
  const canStart = canAttemptStart && isApproved && task.status === 'scheduled' && Boolean(task.technician_id);

  // Start disabled reason string — covers the remaining task-level gates only.
  let startDisabledReason = '';
  if (!isApproved) startDisabledReason = 'Schedule is not published yet.';
  else if (task.status !== 'scheduled') startDisabledReason = `Task is ${task.status}.`;
  else if (!task.technician_id) startDisabledReason = 'This PM has no assigned technician yet.';

  let photosHtml = photoUrls.map((p, idx) => `
    <div class="relative group rounded-xl overflow-hidden bg-slate-100 aspect-square shadow-sm cursor-pointer border border-slate-200 hover:border-slate-400 transition-all">
      <img src="${p.url}" alt="PM Evidence ${idx + 1}" data-photo-url="${p.url}" class="lightbox-trigger w-full h-full object-cover">
      <div class="absolute inset-0 bg-slate-900/20 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
        <span class="bg-slate-900/80 text-white text-[10px] font-bold px-2 py-1 rounded">Click to Zoom</span>
      </div>
      ${(task.status === 'in_progress' || task.status === 'completed') && isOwner ? `
        <button data-photo-id="${p.id}" data-photo-path="${p.path}" class="delete-photo-btn absolute top-2 right-2 bg-rose-600 text-white text-xs px-2 py-1 rounded-md opacity-90 hover:opacity-100 shadow-sm">Delete</button>
      ` : ''}
    </div>
  `).join('');

  app.innerHTML = `
    <!-- Top Back Navigation -->
    <div>
      <a href="${profile.role === 'team_lead' ? '../lead/schedule.html' : 'dashboard.html'}" class="inline-flex items-center text-xs font-semibold text-slate-500 hover:text-slate-900 bg-white px-3 py-2 rounded-lg shadow-sm">
        &larr; Back to ${profile.role === 'team_lead' ? 'Schedule' : 'Dashboard'}
      </a>
    </div>

    <!-- Main Card -->
    <div class="bg-white rounded-2xl p-6 sm:p-8 shadow-sm space-y-6">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <h2 class="text-2xl font-bold text-slate-900 tracking-tight">${task.machines?.code} ${task.sequence === 2 ? '(2P)' : '(PM)'}</h2>
          <p class="text-xs font-semibold uppercase tracking-wider text-slate-400 mt-0.5">Line ${task.machines?.line || 'N/A'} &bull; ${task.machines?.location === 'terminal_1' ? 'Terminal 1' : 'Transit'}</p>
        </div>
        <div>
          ${renderStatusBadge(task.status, isOverdue, { leadHandled })}
        </div>
      </div>

      <!-- Dates & Info Grid -->
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div class="bg-slate-50 p-4 rounded-xl">
          <span class="block text-xs font-semibold uppercase text-slate-400 mb-1">Scheduled Night</span>
          <span class="font-bold text-slate-800 text-sm">${formatDateDDMMYYYY(task.scheduled_date)}</span>
        </div>
        <div class="bg-slate-50 p-4 rounded-xl">
          <span class="block text-xs font-semibold uppercase text-slate-400 mb-1">Tolerance Limit</span>
          <span class="font-bold text-slate-800 text-sm">${formatDateDDMMYYYY(task.latest_allowed_date)}</span>
        </div>
      </div>

      ${task.postponed ? `
        <div class="bg-amber-50 p-4 rounded-xl text-amber-900 text-xs sm:text-sm font-medium space-y-1">
          <span class="font-bold block uppercase tracking-wider text-[10px]">Postponed to Alternate Night</span>
          <p>Reason: ${task.postpone_reason || 'N/A'}</p>
        </div>
      ` : ''}

      ${renderPmTrail(task) ? `
        <div class="bg-slate-50 border border-slate-100 p-3 rounded-xl">
          ${renderPmTrail(task)}
        </div>
      ` : ''}

      <!-- Execution Status Section -->
      ${task.status === 'scheduled' ? `
        <div class="space-y-3 pt-2">
          ${isOverdue ? `
            <div class="bg-rose-50 p-4 rounded-xl text-rose-900 text-xs sm:text-sm font-medium">
              This PM was planned for ${formatDateDDMMYYYY(task.scheduled_date)} and is overdue. You can still start and complete it.
            </div>
          ` : ''}
          ${canAttemptStart ? `
            <button id="start-pm-btn" ${!canStart ? 'disabled' : ''} class="w-full py-4 ${isTeamLead ? 'bg-violet-600 hover:bg-violet-700' : 'bg-slate-900 hover:bg-slate-800'} text-white font-bold rounded-xl text-base shadow-sm transition-all disabled:bg-slate-200 disabled:text-slate-400 disabled:cursor-not-allowed">
              ${isTeamLead ? `Open PM for ${assignedTechName || 'technician'}` : 'Start PM'}
            </button>
            ${!canStart ? `<p class="text-center text-xs font-medium text-slate-400">${startDisabledReason}</p>` : ''}
            ${isTeamLead && canStart ? `<p class="text-center text-xs font-medium text-violet-600">You are opening this PM on behalf of ${assignedTechName || 'the technician'}. It will show up in violet everywhere to mark that you did it.</p>` : ''}
          ` : `
            <div class="bg-slate-50 border border-slate-200 p-4 rounded-xl text-xs sm:text-sm font-medium text-slate-700 space-y-1">
              <span class="block text-[10px] font-bold uppercase tracking-wider text-slate-400">Start unavailable</span>
              ${!isTechnician
                ? `Only the assigned technician can execute a PM. This one belongs to <span class="font-bold text-slate-900">${assignedTechName || 'nobody (unassigned)'}</span>.`
                : (task.technician_id
                    ? `This PM is assigned to <span class="font-bold text-slate-900">${assignedTechName || 'another technician'}</span>, so only ${assignedTechName || 'that technician'} can start it.`
                    : `This PM has no assigned technician yet. Ask the team lead to assign it to you before starting.`)}
            </div>
          `}
        </div>
      ` : ''}

      ${task.status === 'in_progress' || task.status === 'completed' ? `
        <!-- Timestamps -->
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-slate-50 p-4 rounded-xl">
          <div>
            <span class="block text-[10px] font-semibold uppercase text-slate-400">Started</span>
            <span class="font-bold text-slate-800 text-xs">${formatDateDDMMYYYY(task.started_at)} ${formatTime24h(task.started_at)}</span>
          </div>
          <div>
            <span class="block text-[10px] font-semibold uppercase text-slate-400">Ended</span>
            <span class="font-bold text-slate-800 text-xs">${task.ended_at ? `${formatDateDDMMYYYY(task.ended_at)} ${formatTime24h(task.ended_at)}` : 'In Progress'}</span>
          </div>
          <div>
            <span class="block text-[10px] font-semibold uppercase text-slate-400">Duration</span>
            <span class="font-bold text-slate-800 text-xs">${task.ended_at ? formatDurationMinutes(task.started_at, task.ended_at) : 'Running...'}</span>
          </div>
        </div>

        <!-- Parts Section -->
        <div class="space-y-2">
          <label class="block text-xs font-semibold uppercase text-slate-500">Parts used</label>
          <div id="parts-list" class="space-y-2"></div>
          <span id="parts-status" class="text-[10px] text-slate-400 font-medium block text-right">${editMode ? 'Saved with the correction' : (task.status === 'in_progress' && isTeamLead) ? 'Saved when you close the PM' : task.status === 'in_progress' && isOwner ? 'Auto-saved' : ''}</span>
        </div>
        <div class="space-y-2">
          <label for="pm-notes" class="block text-xs font-semibold uppercase text-slate-500">Notes</label>
          <textarea id="pm-notes" rows="3" ${canFillIn ? '' : 'readonly'} placeholder="Additional note..." class="w-full p-4 bg-slate-100 text-slate-900 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-slate-900 ${canFillIn ? '' : 'cursor-default'}">${task.notes || ''}</textarea>
        </div>
        <div class="space-y-2">
          <label for="tour-count" class="block text-xs font-semibold uppercase text-slate-500">Machine tour count <span class="text-rose-500">*</span></label>
          <input id="tour-count" type="number" min="${editMode ? 0 : rotationGrease?.current_tour_count || 0}" step="1" required
            value="${task.tour_count ?? ''}" ${canFillIn ? '' : 'readonly'}
            placeholder="Enter the current tour count"
            class="w-full p-4 bg-slate-100 text-slate-900 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-slate-900 ${canFillIn ? '' : 'cursor-default'}">
          <p class="text-[10px] text-slate-500">${editMode
            ? `Correcting a submitted PM: enter the right tour count (a whole number, 0 or more). Machine counter is ${rotationGrease?.current_tour_count ?? 0} and never goes back down.`
            : `Required to complete the PM. Current stored tour count: ${rotationGrease?.current_tour_count ?? 0}. The value cannot be negative or lower than the stored counter.`}</p>
        </div>
        ${task.status === 'completed' ? `
          ${editMode ? `
            <div class="bg-violet-50 border border-violet-200 p-4 rounded-xl text-violet-900 text-xs sm:text-sm font-medium space-y-1">
              <span class="font-bold block uppercase tracking-wider text-[10px]">Editing submitted PM</span>
              <p>Correct the notes, parts and tour count below, then press <b>Save corrections</b>. Your name and the date are recorded on this PM.</p>
            </div>
          ` : ''}
          <div class="flex flex-wrap gap-2 pt-2">
            <button id="download-docs-btn" class="px-4 py-3 bg-slate-900 text-white rounded-xl text-sm font-bold">Download documents</button>
            ${editMode ? `
              <button id="save-edit-btn" class="flex-1 min-w-[160px] px-4 py-3 bg-violet-600 text-white rounded-xl text-sm font-bold hover:bg-violet-700 transition-all">Save corrections</button>
              <button id="cancel-edit-btn" class="px-4 py-3 bg-slate-100 text-slate-700 rounded-xl text-sm font-bold hover:bg-slate-200 transition-all">Cancel</button>
            ` : (canEditSubmitted ? `
              <button id="edit-pm-btn" class="px-4 py-3 bg-violet-600 text-white rounded-xl text-sm font-bold hover:bg-violet-700 transition-all">Edit submitted PM</button>
            ` : '')}
          </div>
        ` : ''}

        <!-- Photos Section -->
        <div class="space-y-3 pt-2">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold uppercase text-slate-500">Evidence Photos (${photoUrls.length}/5)</span>
            ${(task.status === 'in_progress' || task.status === 'completed') && isOwner && photoUrls.length < 5 ? `
              <label class="cursor-pointer bg-slate-900 text-white px-3 py-1.5 rounded-lg text-xs font-semibold hover:bg-slate-800 transition-all flex items-center gap-1.5">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
                ${task.status === 'completed' ? 'Add Forgot Photo' : 'Upload Photo'}
                <input id="photo-file-input" type="file" accept="image/*" capture="environment" multiple class="hidden">
              </label>
            ` : ''}
          </div>

          <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
            ${photosHtml || '<p class="text-xs font-medium text-slate-400 py-2 col-span-full">No evidence photos uploaded yet.</p>'}
          </div>
        </div>

        ${task.status === 'in_progress' && (isOwner || isTeamLead) ? `
          <div class="pt-4">
            <button id="end-pm-btn" class="w-full py-4 ${isTeamLead ? 'bg-violet-600 hover:bg-violet-700' : 'bg-emerald-700 hover:bg-emerald-800'} text-white font-bold rounded-xl text-base shadow-sm transition-all">
              ${isTeamLead ? 'Close PM' : 'End PM'}
            </button>
            ${isTeamLead && !isOwner ? `<p class="pt-2 text-center text-xs font-medium text-violet-600">You are closing this PM for ${assignedTechName || 'the technician'}. It will show up in violet everywhere to mark that you did it.</p>` : ''}
          </div>
        ` : ''}
      ` : ''}
    </div>
  `;

  // Parts state: catalog entries pre-checked from anything already saved on the task.
  const savedParts = Array.isArray(task.parts) ? task.parts : [];
  const partsState = PART_CATALOG.map(part => {
    const saved = savedParts.find(p => (p.reference || '').trim() === part.reference);
    return {
      ...part,
      checked: Boolean(saved),
      quantity: saved ? (saved.quantity ?? '') : ''
    };
  });

  const partsList = document.getElementById('parts-list');
  // Parts are editable while the PM runs and while a submitted PM is corrected.
  const isPartsEditable = canFillIn;

  const renderParts = (parts) => {
    if (!partsList) return;
    partsList.innerHTML = parts.map((part, index) => `
      <div class="part-row flex items-center gap-3 p-3 rounded-xl ${part.checked ? 'bg-slate-100' : 'bg-slate-50'}" data-index="${index}">
        <input type="checkbox" data-part="used" ${part.checked ? 'checked' : ''} ${!isPartsEditable ? 'disabled' : ''}
          class="part-check w-5 h-5 rounded border-slate-300 text-slate-900 focus:ring-slate-900 cursor-pointer shrink-0">
        <label class="flex-1 min-w-0 cursor-pointer">
          <span class="block text-sm font-semibold ${part.checked ? 'text-slate-900' : 'text-slate-400'}">${part.designation}</span>
          <span class="block text-[11px] font-medium ${part.checked ? 'text-slate-500' : 'text-slate-300'}">${part.reference}</span>
        </label>
        <input type="number" min="1" step="1" data-part="quantity" value="${escapeAttribute(part.quantity)}" placeholder="Qty"
          ${!part.checked || !isPartsEditable ? 'disabled' : ''}
          class="part-qty w-20 p-2 bg-white border border-slate-200 rounded-lg text-sm font-bold text-center text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900 disabled:bg-slate-100 disabled:text-slate-300 disabled:border-slate-100">
      </div>
    `).join('');
  };
  renderParts(partsState);

  const collectParts = () => [...document.querySelectorAll('.part-row')]
    .filter(row => row.querySelector('[data-part="used"]').checked)
    .map(row => ({
      designation: PART_CATALOG[Number(row.dataset.index)].designation,
      reference: PART_CATALOG[Number(row.dataset.index)].reference,
      quantity: row.querySelector('[data-part="quantity"]').value.trim()
    }))
    .filter(part => part.quantity !== '' && Number(part.quantity) > 0);

  partsList?.addEventListener('change', (e) => {
    const row = e.target.closest('.part-row');
    if (!row || !e.target.matches('[data-part="used"]')) return;
    const index = Number(row.dataset.index);
    partsState[index].checked = e.target.checked;
    if (e.target.checked && (partsState[index].quantity === '' || Number(partsState[index].quantity) <= 0)) {
      partsState[index].quantity = '1';
    }
    renderParts(partsState);
  });

  // Attach Lightbox triggers
  app.querySelectorAll('.lightbox-trigger').forEach(img => {
    img.addEventListener('click', () => {
      const url = img.getAttribute('data-photo-url');
      if (url) openPhotoLightbox(url, `${task.machines?.code} Evidence Photo`);
    });
  });

  // Attach Start PM Handler
  const startBtn = document.getElementById('start-pm-btn');
  if (startBtn && canStart) {
    startBtn.addEventListener('click', async () => {
      try {
        startBtn.disabled = true;
        startBtn.textContent = isTeamLead ? "Opening..." : "Starting...";
        const { error: rpcErr } = await supabase.rpc('start_pm', {
          p_task_id: task.id,
          p_postpone_reason: null
        });
        if (rpcErr) throw rpcErr;
        showToast(isTeamLead ? `PM opened for ${assignedTechName || 'the technician'}` : "PM started successfully", "success");
        await renderTaskDetails(profile, serverCtx, state);
      } catch (err) {
        showToast(err.message || "Failed to start PM", "error");
        startBtn.disabled = false;
        startBtn.textContent = isTeamLead ? `Open PM for ${assignedTechName || 'technician'}` : "Start PM";
      }
    });
  }

  // Debounced notes and parts auto-saver
  const notesTextarea = document.getElementById('pm-notes');
  if (notesTextarea && task.status === 'in_progress' && isOwner) {
    let saveTimeout = null;
    notesTextarea.addEventListener('input', () => {
      const statusEl = document.getElementById('notes-status');
      if (statusEl) statusEl.textContent = 'Saving...';
      clearTimeout(saveTimeout);
      saveTimeout = setTimeout(async () => {
        try {
          const { error: notesError } = await supabase.rpc('save_pm_notes', {
            p_task_id: task.id,
            p_notes: notesTextarea.value
          });
          if (notesError) throw notesError;
          if (statusEl) statusEl.textContent = 'Saved';
        } catch (e) {
          if (statusEl) statusEl.textContent = 'Save error';
        }
      }, 1500);
    });
    const saveParts = async () => {
      const statusEl = document.getElementById('parts-status');
      if (statusEl) statusEl.textContent = 'Saving...';
      const { error: partsError } = await supabase.rpc('save_pm_parts', {
        p_task_id: task.id,
        p_parts: collectParts()
      });
      if (partsError) throw partsError;
      if (statusEl) statusEl.textContent = 'Saved';
    };
    let partsSaveTimeout;
    const queuePartsSave = () => {
      clearTimeout(partsSaveTimeout);
      partsSaveTimeout = setTimeout(() => saveParts().catch(() => {
        const statusEl = document.getElementById('parts-status');
        if (statusEl) statusEl.textContent = 'Save error';
      }), 700);
    };
    partsList?.addEventListener('input', queuePartsSave);
    partsList?.addEventListener('change', (e) => {
      if (e.target.matches('[data-part="used"]')) queuePartsSave();
    });
  }

  // ---- Edit a SUBMITTED (completed) PM — technician or team lead (SPECS §9) ----
  // Only notes, parts and tour count are corrected; status, times and dates
  // stay untouched. save_pm_edits stamps edited_by / edited_by_name / edited_at.
  document.getElementById('edit-pm-btn')?.addEventListener('click', async () => {
    await renderTaskDetails(profile, serverCtx, { editMode: true });
  });

  document.getElementById('cancel-edit-btn')?.addEventListener('click', async () => {
    await renderTaskDetails(profile, serverCtx, { editMode: false });
  });

  const saveEditBtn = document.getElementById('save-edit-btn');
  if (saveEditBtn) {
    saveEditBtn.addEventListener('click', async () => {
      const tourValue = document.getElementById('tour-count')?.value.trim();
      if (tourValue === '') {
        showToast('Tour count is required', 'error');
        document.getElementById('tour-count')?.focus();
        return;
      }
      const tourCount = Number(tourValue);
      if (!Number.isSafeInteger(tourCount) || tourCount < 0) {
        showToast('Tour count must be a whole number of 0 or more', 'error');
        document.getElementById('tour-count')?.focus();
        return;
      }

      if (!await confirmAction('Save the corrections to this submitted PM? The correction is recorded with your name and the date.', { title: 'Save corrections', confirmLabel: 'Save corrections' })) return;

      try {
        saveEditBtn.disabled = true;
        saveEditBtn.textContent = 'Saving...';
        const { error: editErr } = await supabase.rpc('save_pm_edits', {
          p_task_id: task.id,
          p_notes: document.getElementById('pm-notes')?.value ?? null,
          p_parts: collectParts(),
          p_tour_count: tourCount
        });
        if (editErr) throw editErr;
        showToast('Submitted PM updated', 'success');
        await renderTaskDetails(profile, serverCtx, { editMode: false });
      } catch (err) {
        showToast(err.message || 'Could not save the correction', 'error');
        saveEditBtn.disabled = false;
        saveEditBtn.textContent = 'Save corrections';
      }
    });
  }

  // Photo Upload Handler (Supports uploading during in_progress or completed)
  const photoInput = document.getElementById('photo-file-input');
  if (photoInput) {
    photoInput.addEventListener('change', async (e) => {
      const files = Array.from(e.target.files);
      if (!files || files.length === 0) return;

      if (photoUrls.length + files.length > 5) {
        showToast("Maximum 5 photos allowed per PM", "error");
        return;
      }

      showToast("Compressing and uploading photo(s)...", "info");

      for (const file of files) {
        try {
          const compressedBlob = await compressImage(file);
          const photoUuid = crypto.randomUUID();
          const storagePath = `${task.id}/${photoUuid}.jpg`;

          // Upload to bucket
          const { error: uploadErr } = await supabase.storage
            .from('pm-photos')
            .upload(storagePath, compressedBlob, { contentType: 'image/jpeg' });

          if (uploadErr) throw uploadErr;

          // Insert row
          const { error: dbErr } = await supabase
            .from('pm_photos')
            .insert({
              pm_task_id: task.id,
              storage_path: storagePath,
              uploaded_by: profile.id
            });

          if (dbErr) throw dbErr;
        } catch (err) {
          showToast(`Photo upload failed: ${err.message}`, "error");
        }
      }

      await renderTaskDetails(profile, serverCtx, state);
    });
  }

  // Delete Photo Handlers
  document.querySelectorAll('.delete-photo-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation(); // prevent opening lightbox
      const photoId = btn.dataset.photoId;
      const photoPath = btn.dataset.photoPath;

      if (!await confirmAction('Delete this evidence photo?', { title: 'Delete photo', confirmLabel: 'Delete photo', danger: true })) return;

      try {
        await supabase.storage.from('pm-photos').remove([photoPath]);
        await supabase.from('pm_photos').delete().eq('id', photoId);
        showToast("Photo deleted", "success");
        await renderTaskDetails(profile, serverCtx);
      } catch (err) {
        showToast("Delete failed", "error");
      }
    });
  });

  // End PM Button Handler
  const endBtn = document.getElementById('end-pm-btn');
  if (endBtn) {
    endBtn.addEventListener('click', async () => {
      // Validate the tour count first so the technician is not asked to confirm a PM we cannot save.
      const tourCountValue = document.getElementById('tour-count')?.value.trim();
      const previousTourCount = Number(rotationGrease?.current_tour_count || 0);
      if (tourCountValue === '') {
        showToast('Tour count is required to complete the PM', 'error');
        document.getElementById('tour-count')?.focus();
        return;
      }
      const tourCount = Number(tourCountValue);
      if (!Number.isSafeInteger(tourCount) || tourCount < 0 || tourCount < previousTourCount) {
        showToast(`Tour count must be an integer of at least ${previousTourCount}`, 'error');
        document.getElementById('tour-count')?.focus();
        return;
      }

      const confirmText = isTeamLead && !isOwner
        ? `Close this PM for ${assignedTechName || 'the technician'}?`
        : 'End and complete this PM?';
      if (!await confirmAction(confirmText, { title: isTeamLead ? 'Close PM' : 'Complete PM', confirmLabel: isTeamLead ? 'Close PM' : 'Complete PM' })) return;

      try {
        endBtn.disabled = true;
        endBtn.textContent = isTeamLead ? "Closing..." : "Ending...";
        const finalNotes = document.getElementById('pm-notes')?.value;
        const finalParts = collectParts();
        const { error: rpcErr } = await supabase.rpc('end_pm', {
          p_task_id: task.id,
          p_notes: finalNotes,
          p_parts: finalParts,
          p_tour_count: tourCount
        });
        if (rpcErr) throw rpcErr;
        showToast(isTeamLead ? "PM closed successfully" : "PM completed successfully", "success");
        await renderTaskDetails(profile, serverCtx, state);
      } catch (err) {
        showToast(err.message || "Failed to end PM", "error");
        endBtn.disabled = false;
        endBtn.textContent = isTeamLead ? "Close PM" : "End PM";
      }
    });
  }

  document.getElementById('download-docs-btn')?.addEventListener('click', async (event) => {
    event.currentTarget.disabled = true;
    try {
      const mode = await downloadPmDocuments(task, technician?.full_name);
      showToast(
        mode === 'zip'
          ? 'Documents downloaded as a single ZIP file'
          : 'Documents downloaded — tap Allow if your browser asks to save multiple files',
        'success'
      );
    } catch (err) {
      showToast(err.message || 'Could not generate documents', 'error');
    } finally {
      event.currentTarget.disabled = false;
    }
  });
}

init();
