// Team Lead PM Summary & Historical Audit Page
// Displays all PMs ever done for each machine with evidence photos,
// consumed parts, and direct downloads for filled Word reports and Excel checklists.

import { requireRole } from '../guard.js';
import { supabase } from '../supabase-client.js';
import { renderTopBar, showToast, openPhotoLightbox, wasLeadHandled, renderPmTrail } from '../ui.js';
import { downloadRapportDocx, downloadChecklistXlsx, downloadPmDocuments } from '../pm-documents.js';
import { formatDateDDMMYYYY } from '../time.js';

// Global state
let allTasks = [];
let allMachines = [];
const photoUrlCache = new Map(); // storage_path -> signedUrl

const filters = {
  machineId: 'all',
  location: 'all',
  status: 'completed',
  datePreset: 'all',
  dateFrom: '',
  dateTo: '',
  searchQuery: '',
  viewMode: 'grouped' // 'grouped' (by machine) or 'timeline' (flat)
};

const expandedMachines = new Set();

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function pad(value) {
  return String(value).padStart(2, '0');
}

function parseDate(value) {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [year, month, day] = value.split('-').map(Number);
    return new Date(year, month - 1, day);
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getIsoWeek(dateValue) {
  const date = parseDate(dateValue);
  if (!date) return '';
  const local = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = (local.getDay() + 6) % 7;
  local.setDate(local.getDate() - day + 3);
  const weekYearStart = new Date(local.getFullYear(), 0, 4);
  const startDay = (weekYearStart.getDay() + 6) % 7;
  weekYearStart.setDate(weekYearStart.getDate() - startDay);
  return Math.floor((local - weekYearStart) / 86400000 / 7) + 1;
}

function formatDuration(startedAt, endedAt) {
  const from = parseDate(startedAt);
  const to = parseDate(endedAt);
  if (!from || !to) return '';
  const minutes = Math.max(0, Math.round((to - from) / 60000));
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours && rest) return `${hours} h ${pad(rest)} min`;
  if (hours) return `${hours} h`;
  return `${rest} min`;
}

function formatTime(value) {
  const date = parseDate(value);
  return date ? `${pad(date.getHours())}:${pad(date.getMinutes())}` : '';
}

function formatDateTime(value) {
  const date = parseDate(value);
  if (!date) return '—';
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

async function init() {
  const guard = await requireRole('team_lead');
  if (!guard) return;

  renderTopBar(document.getElementById('top-bar'), guard.profile, 'PM Summary');
  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="py-16 text-center text-slate-500">
      <div class="inline-block animate-spin rounded-full h-8 w-8 border-4 border-slate-300 border-t-slate-900 mb-3"></div>
      <p class="text-sm font-semibold">Loading fleet maintenance history...</p>
    </div>
  `;

  await loadData();
  render();
}

async function loadData() {
  try {
    const [machinesRes, tasksRes] = await Promise.all([
      supabase
        .from('machines')
        .select('*')
        .order('sort_order', { ascending: true })
        .order('code', { ascending: true }),
      supabase
        .from('pm_tasks')
        .select(`
          id,
          sequence,
          scheduled_date,
          latest_allowed_date,
          status,
          started_at,
          ended_at,
          postponed,
          postpone_reason,
          notes,
          parts,
          tour_count,
          started_by_name,
          started_by_lead,
          ended_by_name,
          ended_by_lead,
          edited_by_name,
          edited_at,
          technician_name_snapshot,
          created_at,
          updated_at,
          machines (
            id,
            code,
            location,
            line,
            is_active
          ),
          profiles:technician_id (
            id,
            full_name,
            username
          ),
          pm_photos (
            id,
            storage_path,
            created_at
          )
        `)
        .order('scheduled_date', { ascending: false })
        .order('started_at', { ascending: false })
    ]);

    if (machinesRes.error) throw machinesRes.error;
    if (tasksRes.error) throw tasksRes.error;

    allMachines = machinesRes.data || [];
    allTasks = tasksRes.data || [];

    // Pre-expand all machines by default so the team lead sees everything cleanly
    allMachines.forEach(m => expandedMachines.add(m.id));

  } catch (err) {
    showToast(`Error loading data: ${err.message}`, 'error');
  }
}

// Prefetch signed photo URLs in batches for the rendered tasks
async function ensurePhotoUrls(tasks) {
  const pathsNeeded = [];
  for (const t of tasks) {
    if (Array.isArray(t.pm_photos)) {
      for (const p of t.pm_photos) {
        if (p.storage_path && !photoUrlCache.has(p.storage_path)) {
          pathsNeeded.push(p.storage_path);
        }
      }
    }
  }

  if (pathsNeeded.length === 0) return;

  // Batch in chunks of 50
  const chunkSize = 50;
  for (let i = 0; i < pathsNeeded.length; i += chunkSize) {
    const chunk = pathsNeeded.slice(i, i + chunkSize);
    try {
      const { data: signedData, error } = await supabase.storage
        .from('pm-photos')
        .createSignedUrls(chunk, 3600);

      if (!error && Array.isArray(signedData)) {
        for (const item of signedData) {
          if (item?.signedUrl && item?.path) {
            photoUrlCache.set(item.path, item.signedUrl);
          }
        }
      } else {
        // Fallback individually if batch fails
        await Promise.all(chunk.map(async (path) => {
          const { data } = await supabase.storage
            .from('pm-photos')
            .createSignedUrl(path, 3600);
          if (data?.signedUrl) {
            photoUrlCache.set(path, data.signedUrl);
          }
        }));
      }
    } catch {
      // Silently proceed; individual photos will show placeholder if unsigned
    }
  }
}

function getFilteredTasks() {
  const query = filters.searchQuery.trim().toLowerCase();
  const now = new Date();

  return allTasks.filter(task => {
    // Machine filter
    if (filters.machineId !== 'all' && task.machines?.id !== filters.machineId) {
      return false;
    }

    // Location filter
    if (filters.location !== 'all' && task.machines?.location !== filters.location) {
      return false;
    }

    // Status filter
    if (filters.status !== 'all') {
      if (task.status !== filters.status) return false;
    }

    // Date Presets
    const targetDate = parseDate(task.started_at || task.scheduled_date);
    if (filters.datePreset !== 'all' && targetDate) {
      if (filters.datePreset === 'last30') {
        const threshold = new Date(now.getTime() - 30 * 86400000);
        if (targetDate < threshold) return false;
      } else if (filters.datePreset === 'last90') {
        const threshold = new Date(now.getTime() - 90 * 86400000);
        if (targetDate < threshold) return false;
      } else if (filters.datePreset === 'last180') {
        const threshold = new Date(now.getTime() - 180 * 86400000);
        if (targetDate < threshold) return false;
      } else if (filters.datePreset === 'thisYear') {
        const startOfYear = new Date(now.getFullYear(), 0, 1);
        if (targetDate < startOfYear) return false;
      } else if (filters.datePreset === 'custom') {
        const targetStr = (task.started_at || task.scheduled_date || '').slice(0, 10);
        if (filters.dateFrom && targetStr < filters.dateFrom) return false;
        if (filters.dateTo && targetStr > filters.dateTo) return false;
      }
    }

    // Text Search
    if (query) {
      const machineCode = (task.machines?.code || '').toLowerCase();
      const line = (task.machines?.line || '').toLowerCase();
      const tech = (task.technician_name_snapshot || task.profiles?.full_name || '').toLowerCase();
      const notes = (task.notes || '').toLowerCase();
      const reason = (task.postpone_reason || '').toLowerCase();

      let partsMatch = false;
      if (Array.isArray(task.parts)) {
        partsMatch = task.parts.some(p =>
          (p.designation || '').toLowerCase().includes(query) ||
          (p.reference || '').toLowerCase().includes(query)
        );
      }

      const matches = machineCode.includes(query) ||
        line.includes(query) ||
        tech.includes(query) ||
        notes.includes(query) ||
        reason.includes(query) ||
        partsMatch;

      if (!matches) return false;
    }

    return true;
  });
}

function calculateMetrics(filteredTasks) {
  const completed = filteredTasks.filter(t => t.status === 'completed');
  const machineIds = new Set(completed.map(t => t.machines?.id).filter(Boolean));

  let totalPartsCount = 0;
  let totalPhotosCount = 0;

  for (const t of completed) {
    if (Array.isArray(t.parts)) {
      for (const p of t.parts) {
        const qty = Number(p.quantity);
        if (Number.isFinite(qty) && qty > 0) totalPartsCount += qty;
      }
    }
    if (Array.isArray(t.pm_photos)) {
      totalPhotosCount += t.pm_photos.length;
    }
  }

  return {
    totalCompleted: completed.length,
    machinesCovered: machineIds.size,
    totalParts: totalPartsCount,
    totalPhotos: totalPhotosCount
  };
}

async function render() {
  const app = document.getElementById('app');
  const filteredTasks = getFilteredTasks();
  const metrics = calculateMetrics(filteredTasks);

  // Prefetch photo URLs in background for displayed tasks
  ensurePhotoUrls(filteredTasks).then(() => {
    updatePhotoThumbnails();
  });

  app.innerHTML = `
    <!-- Page Header & Metrics -->
    <div class="space-y-6">
      <div class="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 class="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">PM Summary &amp; History</h1>
          <p class="text-xs sm:text-sm text-slate-500 mt-1">
            Complete historical audit of preventive maintenance across the fleet — view consumed parts, evidence photos, and download reports or checklists.
          </p>
        </div>
        <div class="flex items-center gap-2">
          <button id="refresh-btn" class="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-700 shadow-sm transition-colors">
            <svg class="w-4 h-4 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
            Refresh
          </button>
        </div>
      </div>

      <!-- KPI Metrics Grid -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div class="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/80 shadow-sm">
          <div class="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>PMs Completed</span>
            <span class="p-2 bg-emerald-50 text-emerald-600 rounded-xl">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
            </span>
          </div>
          <p class="text-2xl sm:text-3xl font-black text-slate-900 mt-2">${metrics.totalCompleted}</p>
          <span class="text-[11px] text-slate-400 font-medium mt-0.5 block">Recorded maintenance sessions</span>
        </div>

        <div class="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/80 shadow-sm">
          <div class="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>Machines Maintained</span>
            <span class="p-2 bg-blue-50 text-blue-600 rounded-xl">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4"/></svg>
            </span>
          </div>
          <p class="text-2xl sm:text-3xl font-black text-slate-900 mt-2">${metrics.machinesCovered} <span class="text-sm font-medium text-slate-400">/ ${allMachines.length}</span></p>
          <span class="text-[11px] text-slate-400 font-medium mt-0.5 block">With at least 1 completed PM</span>
        </div>

        <div class="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/80 shadow-sm">
          <div class="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>Parts Consumed</span>
            <span class="p-2 bg-amber-50 text-amber-600 rounded-xl">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4"/></svg>
            </span>
          </div>
          <p class="text-2xl sm:text-3xl font-black text-slate-900 mt-2">${metrics.totalParts}</p>
          <span class="text-[11px] text-slate-400 font-medium mt-0.5 block">Total items replaced</span>
        </div>

        <div class="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/80 shadow-sm">
          <div class="flex items-center justify-between text-slate-500 text-xs font-semibold uppercase tracking-wider">
            <span>Evidence Photos</span>
            <span class="p-2 bg-indigo-50 text-indigo-600 rounded-xl">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
            </span>
          </div>
          <p class="text-2xl sm:text-3xl font-black text-slate-900 mt-2">${metrics.totalPhotos}</p>
          <span class="text-[11px] text-slate-400 font-medium mt-0.5 block">Attached visual proofs</span>
        </div>
      </div>

      <!-- Filter Controls (Anti-Cluster Bar) -->
      <div class="bg-white rounded-2xl p-4 sm:p-6 border border-slate-200 shadow-sm space-y-4">
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <!-- Live Search -->
          <div>
            <label class="block text-xs font-semibold text-slate-500 mb-1.5 uppercase">Search</label>
            <div class="relative">
              <input type="text" id="search-input" value="${escapeHtml(filters.searchQuery)}" placeholder="Machine, tech, notes, part..." class="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm font-medium text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-slate-900">
              <svg class="w-4 h-4 text-slate-400 absolute left-3 top-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
            </div>
          </div>

          <!-- Machine Selector -->
          <div>
            <label class="block text-xs font-semibold text-slate-500 mb-1.5 uppercase">Machine</label>
            <select id="machine-filter" class="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm font-semibold text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-slate-900">
              <option value="all">All Machines (${allMachines.length})</option>
              ${allMachines.map(m => `
                <option value="${m.id}" ${filters.machineId === m.id ? 'selected' : ''}>
                  ${m.code} (${m.location === 'terminal_1' ? 'T1' : 'Transit'} - ${m.line || '—'})
                </option>
              `).join('')}
            </select>
          </div>

          <!-- Location Selector -->
          <div>
            <label class="block text-xs font-semibold text-slate-500 mb-1.5 uppercase">Location</label>
            <select id="location-filter" class="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm font-semibold text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-slate-900">
              <option value="all" ${filters.location === 'all' ? 'selected' : ''}>All Locations</option>
              <option value="terminal_1" ${filters.location === 'terminal_1' ? 'selected' : ''}>Terminal 1</option>
              <option value="transit" ${filters.location === 'transit' ? 'selected' : ''}>Transit</option>
            </select>
          </div>

          <!-- Status Selector -->
          <div>
            <label class="block text-xs font-semibold text-slate-500 mb-1.5 uppercase">Status</label>
            <select id="status-filter" class="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs sm:text-sm font-semibold text-slate-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-slate-900">
              <option value="completed" ${filters.status === 'completed' ? 'selected' : ''}>Completed PMs Only</option>
              <option value="in_progress" ${filters.status === 'in_progress' ? 'selected' : ''}>In Progress</option>
              <option value="scheduled" ${filters.status === 'scheduled' ? 'selected' : ''}>Scheduled</option>
              <option value="all" ${filters.status === 'all' ? 'selected' : ''}>All Statuses</option>
            </select>
          </div>
        </div>

        <!-- Secondary Filters: Date Presets & View Mode Toggle -->
        <div class="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-xs font-semibold text-slate-500 uppercase mr-1">Time Range:</span>
            <button data-preset="all" class="preset-btn px-2.5 py-1 rounded-lg text-xs font-semibold ${filters.datePreset === 'all' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">All Time</button>
            <button data-preset="last30" class="preset-btn px-2.5 py-1 rounded-lg text-xs font-semibold ${filters.datePreset === 'last30' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">Last 30 Days</button>
            <button data-preset="last90" class="preset-btn px-2.5 py-1 rounded-lg text-xs font-semibold ${filters.datePreset === 'last90' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">Last 3 Months</button>
            <button data-preset="last180" class="preset-btn px-2.5 py-1 rounded-lg text-xs font-semibold ${filters.datePreset === 'last180' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">Last 6 Months</button>
            <button data-preset="thisYear" class="preset-btn px-2.5 py-1 rounded-lg text-xs font-semibold ${filters.datePreset === 'thisYear' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">This Year</button>
            <button data-preset="custom" class="preset-btn px-2.5 py-1 rounded-lg text-xs font-semibold ${filters.datePreset === 'custom' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}">Custom Range</button>
          </div>

          <div class="flex items-center gap-2">
            <!-- View Mode Switcher -->
            <div class="inline-flex rounded-xl bg-slate-100 p-0.5 border border-slate-200">
              <button id="view-grouped-btn" class="px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${filters.viewMode === 'grouped' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-900'}">
                Grouped by Machine
              </button>
              <button id="view-timeline-btn" class="px-3 py-1.5 rounded-lg text-xs font-bold transition-all ${filters.viewMode === 'timeline' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-900'}">
                Timeline Feed
              </button>
            </div>

            ${filters.viewMode === 'grouped' ? `
              <button id="toggle-all-machines-btn" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-lg text-xs font-semibold text-slate-700 transition-colors">
                ${expandedMachines.size === allMachines.length ? 'Collapse All' : 'Expand All'}
              </button>
            ` : ''}
          </div>
        </div>

        <!-- Custom Date Range Row (Shown only if custom is chosen) -->
        ${filters.datePreset === 'custom' ? `
          <div class="flex flex-wrap items-center gap-3 pt-3 border-t border-slate-100 animate-fadeIn">
            <span class="text-xs font-semibold text-slate-500">From:</span>
            <input type="date" id="date-from-input" value="${filters.dateFrom}" class="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-800 focus:bg-white focus:ring-2 focus:ring-slate-900">
            <span class="text-xs font-semibold text-slate-500">To:</span>
            <input type="date" id="date-to-input" value="${filters.dateTo}" class="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-800 focus:bg-white focus:ring-2 focus:ring-slate-900">
            <button id="apply-custom-date" class="px-3 py-1.5 bg-slate-900 text-white text-xs font-bold rounded-lg shadow-sm">Apply</button>
          </div>
        ` : ''}
      </div>

      <!-- Main Content Area -->
      <div id="content-container" class="space-y-6">
        ${renderContent(filteredTasks)}
      </div>
    </div>
  `;

  attachEventListeners();
}

function renderContent(filteredTasks) {
  if (filteredTasks.length === 0) {
    return `
      <div class="bg-white rounded-2xl p-12 text-center border border-slate-200 shadow-sm space-y-3">
        <div class="w-12 h-12 bg-slate-100 text-slate-400 rounded-2xl flex items-center justify-center mx-auto">
          <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9.172 16.172a4 4 0 015.656 0M9 10h.01M15 10h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>
        </div>
        <h3 class="text-base font-bold text-slate-900">No Preventive Maintenance records found</h3>
        <p class="text-xs text-slate-500 max-w-sm mx-auto">No PM records match the active filters. Try loosening your search query, changing status, or selecting a broader date range.</p>
        <button id="reset-filters-btn" class="mt-2 px-4 py-2 bg-slate-900 text-white rounded-xl text-xs font-bold hover:bg-slate-800 transition-colors">Reset All Filters</button>
      </div>
    `;
  }

  if (filters.viewMode === 'timeline') {
    return `
      <div class="space-y-4">
        <div class="flex items-center justify-between text-xs font-semibold text-slate-500 px-1">
          <span>Showing ${filteredTasks.length} PM records chronologically</span>
        </div>
        <div class="space-y-4">
          ${filteredTasks.map(task => renderTaskCard(task)).join('')}
        </div>
      </div>
    `;
  }

  // Default: Grouped by Machine
  // Group tasks by machine id
  const tasksByMachine = new Map();
  allMachines.forEach(m => tasksByMachine.set(m.id, []));

  filteredTasks.forEach(task => {
    const mId = task.machines?.id;
    if (mId && tasksByMachine.has(mId)) {
      tasksByMachine.get(mId).push(task);
    }
  });

  // Filter out machines with 0 matching tasks if a specific machine filter or search is active
  const machinesToDisplay = allMachines.filter(m => {
    const list = tasksByMachine.get(m.id) || [];
    if (filters.machineId !== 'all') return m.id === filters.machineId;
    if (filters.location !== 'all' && m.location !== filters.location) return false;
    if (filters.searchQuery.trim()) return list.length > 0;
    return true; // show all machines in normal view
  });

  return `
    <div class="space-y-4">
      <div class="flex items-center justify-between text-xs font-semibold text-slate-500 px-1">
        <span>Fleet Overview &bull; ${machinesToDisplay.length} machines (${filteredTasks.length} total PMs found)</span>
      </div>
      <div class="space-y-4">
        ${machinesToDisplay.map(m => {
          const mTasks = tasksByMachine.get(m.id) || [];
          const isExpanded = expandedMachines.has(m.id);
          return renderMachineGroup(m, mTasks, isExpanded);
        }).join('')}
      </div>
    </div>
  `;
}

function renderMachineGroup(machine, tasks, isExpanded) {
  const completedCount = tasks.filter(t => t.status === 'completed').length;
  const latestTask = tasks[0];
  const latestDate = latestTask?.started_at || latestTask?.scheduled_date;

  let totalMachineParts = 0;
  tasks.forEach(t => {
    if (Array.isArray(t.parts)) {
      t.parts.forEach(p => {
        const q = Number(p.quantity);
        if (Number.isFinite(q) && q > 0) totalMachineParts += q;
      });
    }
  });

  const latestTourCount = tasks.find(t => t.tour_count != null)?.tour_count;

  return `
    <div class="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-sm transition-all" data-machine-container="${machine.id}">
      <!-- Machine Accordion Header -->
      <div class="machine-group-header p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3 cursor-pointer select-none hover:bg-slate-50/80 transition-colors" data-machine-id="${machine.id}">
        <div class="flex items-center gap-3 min-w-0">
          <div class="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center font-black text-sm shrink-0">
            ${escapeHtml(machine.code)}
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="font-extrabold text-slate-900 text-base tracking-tight">${escapeHtml(machine.code)}</span>
              <span class="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase ${machine.location === 'terminal_1' ? 'bg-sky-50 text-sky-700 border border-sky-200' : 'bg-purple-50 text-purple-700 border border-purple-200'}">
                ${machine.location === 'terminal_1' ? 'Terminal 1' : 'Transit'} &bull; ${escapeHtml(machine.line || '—')}
              </span>
              ${!machine.is_active ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-400">Inactive</span>' : ''}
            </div>
            <p class="text-xs text-slate-500 mt-0.5 font-medium truncate">
              ${completedCount} completed PMs &bull; ${totalMachineParts} parts replaced ${latestTourCount != null ? `&bull; ${latestTourCount.toLocaleString()} tours` : ''}
            </p>
          </div>
        </div>

        <div class="flex items-center gap-3">
          <div class="text-right hidden sm:block">
            <span class="block text-xs font-bold text-slate-800">${completedCount} done</span>
            <span class="block text-[11px] text-slate-400">${latestDate ? `Latest: ${formatDateDDMMYYYY(latestDate)}` : 'No PM yet'}</span>
          </div>
          <button class="w-8 h-8 rounded-lg bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-600 transition-transform ${isExpanded ? 'rotate-180' : ''}" title="${isExpanded ? 'Collapse' : 'Expand'}">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg>
          </button>
        </div>
      </div>

      <!-- Expandable Machine Tasks Body -->
      ${isExpanded ? `
        <div class="border-t border-slate-100 p-4 sm:p-5 bg-slate-50/50 space-y-4">
          ${tasks.length === 0 ? `
            <div class="text-center py-6 text-slate-400 text-xs font-medium bg-white rounded-xl border border-dashed border-slate-200">
              No PM records found for machine ${escapeHtml(machine.code)} with current filters.
            </div>
          ` : `
            <div class="space-y-4">
              ${tasks.map(t => renderTaskCard(t)).join('')}
            </div>
          `}
        </div>
      ` : ''}
    </div>
  `;
}

function renderTaskCard(task) {
  const isSequence2 = task.sequence === 2;
  const isCompleted = task.status === 'completed';
  const isInProgress = task.status === 'in_progress';
  const isScheduled = task.status === 'scheduled';

  const executionDate = task.started_at || task.ended_at || task.scheduled_date;
  const dateFormatted = formatDateDDMMYYYY(executionDate);
  const weekNumber = getIsoWeek(executionDate);
  const durationText = formatDuration(task.started_at, task.ended_at);
  const techName = task.technician_name_snapshot || task.profiles?.full_name || 'Unassigned';

  // Consumed parts
  const parts = Array.isArray(task.parts) ? task.parts.filter(p => p && (p.designation || p.reference || p.quantity)) : [];

  // Photos
  const photos = Array.isArray(task.pm_photos) ? task.pm_photos : [];

  // Status Badge — violet (solid) whenever the team lead opened/closed the PM.
  const leadHandled = wasLeadHandled(task);
  let statusBadge = '';
  if (isCompleted) {
    statusBadge = leadHandled
      ? `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-violet-600 text-white border border-violet-700">
      <span class="w-1.5 h-1.5 rounded-full bg-white"></span> Completed · Lead
    </span>`
      : `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
      <span class="w-1.5 h-1.5 rounded-full bg-emerald-600"></span> Completed
    </span>`;
  } else if (isInProgress) {
    statusBadge = leadHandled
      ? `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-violet-600 text-white border border-violet-700">
      <span class="w-1.5 h-1.5 rounded-full bg-white animate-pulse"></span> In Progress · Lead
    </span>`
      : `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-200">
      <span class="w-1.5 h-1.5 rounded-full bg-amber-600 animate-pulse"></span> In Progress
    </span>`;
  } else {
    statusBadge = `<span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-700 border border-slate-200">
      Scheduled
    </span>`;
  }

  return `
    <div class="bg-white rounded-2xl p-5 sm:p-6 border border-slate-200/90 shadow-sm hover:shadow transition-all space-y-5" data-task-id="${task.id}">
      <!-- Card Top Info Bar -->
      <div class="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
        <div class="flex flex-wrap items-center gap-2 sm:gap-3">
          <span class="text-base sm:text-lg font-black text-slate-900 tracking-tight">${escapeHtml(task.machines?.code || 'Machine')}</span>
          <span class="px-2 py-0.5 rounded-md text-xs font-black ${isSequence2 ? 'bg-purple-100 text-purple-800' : 'bg-blue-100 text-blue-800'}">
            ${isSequence2 ? '2P' : 'PM'}
          </span>
          <span class="text-xs text-slate-500 font-semibold uppercase tracking-wide">
            ${task.machines?.location === 'terminal_1' ? 'Terminal 1' : 'Transit'} &bull; Line ${escapeHtml(task.machines?.line || '—')}
          </span>
        </div>

        <div class="flex items-center gap-2">
          ${statusBadge}
          <a href="../tech/pm.html?id=${task.id}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg text-xs font-semibold inline-flex items-center gap-1" title="Open task details">
            <span>View</span>
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>
          </a>
        </div>
      </div>

      <!-- Execution Meta Grid -->
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-slate-50 p-3.5 rounded-xl text-xs font-medium">
        <div>
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Date &amp; Week</span>
          <span class="font-bold text-slate-900">${dateFormatted}</span>
          ${weekNumber ? `<span class="text-slate-500 text-[11px] ml-1">(S${weekNumber})</span>` : ''}
        </div>

        <div>
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Duration &amp; Hours</span>
          <span class="font-bold text-slate-900">${durationText || '—'}</span>
          ${task.started_at && task.ended_at ? `<span class="text-slate-500 text-[10px] block">${formatTime(task.started_at)} &rarr; ${formatTime(task.ended_at)}</span>` : ''}
        </div>

        <div>
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Technician</span>
          <span class="font-bold text-slate-900 truncate block">${escapeHtml(techName)}</span>
        </div>

        <div>
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 block">Tour Counter</span>
          <span class="font-bold text-slate-900">${task.tour_count != null ? `${task.tour_count.toLocaleString()} tours` : '—'}</span>
        </div>
      </div>

      ${task.postponed ? `
        <div class="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900 font-medium">
          <strong class="font-bold">Postponed:</strong> ${escapeHtml(task.postpone_reason || 'No reason provided')}
        </div>
      ` : ''}

      ${task.notes ? `
        <div class="p-3.5 bg-slate-50 rounded-xl text-xs text-slate-700">
          <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 block mb-1">Technician Notes:</span>
          <p class="whitespace-pre-wrap leading-relaxed font-medium italic">"${escapeHtml(task.notes)}"</p>
        </div>
      ` : ''}

      ${renderPmTrail(task) ? `
        <div class="p-3 bg-slate-50 rounded-xl">
          ${renderPmTrail(task)}
        </div>
      ` : ''}

      <!-- Consumed Parts in that PM -->
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <span class="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
            <svg class="w-3.5 h-3.5 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4"/></svg>
            Consumed Parts (${parts.length})
          </span>
        </div>

        ${parts.length === 0 ? `
          <div class="p-3 bg-slate-50/70 border border-slate-100 rounded-xl text-xs text-slate-400 italic">
            No replacement parts were consumed during this PM.
          </div>
        ` : `
          <div class="overflow-x-auto rounded-xl border border-slate-200">
            <table class="w-full text-left text-xs">
              <thead class="bg-slate-100/70 text-slate-500 uppercase font-bold text-[10px] border-b border-slate-200">
                <tr>
                  <th class="py-2 px-3">Designation</th>
                  <th class="py-2 px-3">Reference</th>
                  <th class="py-2 px-3 text-right">Quantity Consumed</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-slate-100 bg-white">
                ${parts.map(p => `
                  <tr>
                    <td class="py-2.5 px-3 font-semibold text-slate-900">${escapeHtml(p.designation || '—')}</td>
                    <td class="py-2.5 px-3 font-mono text-[11px] text-slate-500">${escapeHtml(p.reference || '—')}</td>
                    <td class="py-2.5 px-3 text-right font-black text-slate-900">
                      <span class="inline-block px-2 py-0.5 bg-amber-50 text-amber-800 rounded-md border border-amber-200">${escapeHtml(p.quantity || '1')}</span>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>

      <!-- Images Taken Section -->
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <span class="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
            <svg class="w-3.5 h-3.5 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"/></svg>
            Evidence Photos (${photos.length})
          </span>
        </div>

        ${photos.length === 0 ? `
          <div class="p-3 bg-slate-50/70 border border-slate-100 rounded-xl text-xs text-slate-400 italic">
            No evidence photos attached to this PM.
          </div>
        ` : `
          <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-3 pt-1">
            ${photos.map((photo, pIdx) => {
              const signedUrl = photoUrlCache.get(photo.storage_path);
              return `
                <div class="photo-thumb-container relative group aspect-square bg-slate-100 rounded-xl overflow-hidden border border-slate-200 cursor-pointer shadow-sm hover:shadow hover:border-slate-400 transition-all"
                  data-photo-path="${photo.storage_path}"
                  data-photo-url="${signedUrl || ''}"
                  data-photo-title="${escapeHtml(task.machines?.code || 'Machine')} PM Photo (${dateFormatted})">
                  ${signedUrl ? `
                    <img src="${signedUrl}" alt="PM Evidence" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200">
                  ` : `
                    <div class="w-full h-full flex items-center justify-center text-slate-400">
                      <div class="w-5 h-5 border-2 border-slate-300 border-t-slate-600 rounded-full animate-spin"></div>
                    </div>
                  `}
                  <div class="absolute inset-0 bg-slate-900/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
                    <span class="bg-slate-900/90 text-white text-[10px] font-bold px-2 py-1 rounded-md shadow">Zoom Photo</span>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>

      <!-- Action Buttons: Download Documents -->
      <div class="pt-2 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
        <span class="text-xs text-slate-400 font-medium">Download official maintenance documents:</span>

        <div class="flex flex-wrap items-center gap-2">
          <!-- Install / Download Rapport (Word .docx) -->
          <button data-action="download-rapport" data-task-id="${task.id}" class="inline-flex items-center gap-1.5 px-3 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all active:scale-95">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
            Rapport (.docx)
          </button>

          <!-- Install / Download Checklist (Excel .xlsx) -->
          <button data-action="download-checklist" data-task-id="${task.id}" class="inline-flex items-center gap-1.5 px-3 py-2 bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl text-xs font-bold shadow-sm transition-all active:scale-95">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4"/></svg>
            Checklist (.xlsx)
          </button>

          <!-- Download Both (ZIP) -->
          <button data-action="download-both" data-task-id="${task.id}" class="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold shadow-sm transition-all active:scale-95">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"/></svg>
            Both Docs (ZIP)
          </button>
        </div>
      </div>
    </div>
  `;
}

// Update photo thumbnails with signed URLs once cached
function updatePhotoThumbnails() {
  document.querySelectorAll('.photo-thumb-container').forEach(el => {
    const path = el.dataset.photoPath;
    if (path && photoUrlCache.has(path)) {
      const url = photoUrlCache.get(path);
      el.dataset.photoUrl = url;
      if (!el.querySelector('img')) {
        el.innerHTML = `
          <img src="${url}" alt="PM Evidence" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200">
          <div class="absolute inset-0 bg-slate-900/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
            <span class="bg-slate-900/90 text-white text-[10px] font-bold px-2 py-1 rounded-md shadow">Zoom Photo</span>
          </div>
        `;
      }
    }
  });
}

function attachEventListeners() {
  const app = document.getElementById('app');

  // Search input with debounce
  let searchTimeout = null;
  const searchInput = document.getElementById('search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => {
        filters.searchQuery = e.target.value;
        render();
      }, 300);
    });
  }

  // Machine filter
  document.getElementById('machine-filter')?.addEventListener('change', (e) => {
    filters.machineId = e.target.value;
    render();
  });

  // Location filter
  document.getElementById('location-filter')?.addEventListener('change', (e) => {
    filters.location = e.target.value;
    render();
  });

  // Status filter
  document.getElementById('status-filter')?.addEventListener('change', (e) => {
    filters.status = e.target.value;
    render();
  });

  // Date Presets
  document.querySelectorAll('.preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      filters.datePreset = btn.dataset.preset;
      render();
    });
  });

  // Custom date range inputs
  document.getElementById('apply-custom-date')?.addEventListener('click', () => {
    const from = document.getElementById('date-from-input')?.value || '';
    const to = document.getElementById('date-to-input')?.value || '';
    filters.dateFrom = from;
    filters.dateTo = to;
    render();
  });

  // View Mode Buttons
  document.getElementById('view-grouped-btn')?.addEventListener('click', () => {
    filters.viewMode = 'grouped';
    render();
  });

  document.getElementById('view-timeline-btn')?.addEventListener('click', () => {
    filters.viewMode = 'timeline';
    render();
  });

  // Toggle All Machines
  document.getElementById('toggle-all-machines-btn')?.addEventListener('click', () => {
    if (expandedMachines.size === allMachines.length) {
      expandedMachines.clear();
    } else {
      allMachines.forEach(m => expandedMachines.add(m.id));
    }
    render();
  });

  // Reset Filters button
  document.getElementById('reset-filters-btn')?.addEventListener('click', () => {
    filters.machineId = 'all';
    filters.location = 'all';
    filters.status = 'all';
    filters.datePreset = 'all';
    filters.dateFrom = '';
    filters.dateTo = '';
    filters.searchQuery = '';
    render();
  });

  // Refresh button
  document.getElementById('refresh-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.innerHTML = `<span class="inline-block animate-spin h-3.5 w-3.5 border-2 border-slate-500 border-t-slate-900 rounded-full mr-1"></span> Refreshing...`;
    await loadData();
    render();
    showToast('Fleet maintenance data refreshed', 'info');
  });

  // Machine Group Accordion Click
  document.querySelectorAll('.machine-group-header').forEach(header => {
    header.addEventListener('click', (e) => {
      const machineId = header.dataset.machineId;
      if (!machineId) return;
      if (expandedMachines.has(machineId)) {
        expandedMachines.delete(machineId);
      } else {
        expandedMachines.add(machineId);
      }
      render();
    });
  });

  // Photo Lightbox Trigger
  app.querySelectorAll('.photo-thumb-container').forEach(thumb => {
    thumb.addEventListener('click', async () => {
      let url = thumb.dataset.photoUrl;
      const path = thumb.dataset.photoPath;
      const title = thumb.dataset.photoTitle || 'Evidence Photo';

      if (!url && path) {
        showToast('Loading high-resolution photo...', 'info');
        const { data } = await supabase.storage.from('pm-photos').createSignedUrl(path, 3600);
        if (data?.signedUrl) {
          url = data.signedUrl;
          photoUrlCache.set(path, url);
          thumb.dataset.photoUrl = url;
        }
      }

      if (url) {
        openPhotoLightbox(url, title);
      } else {
        showToast('Could not load photo URL', 'error');
      }
    });
  });

  // Document Download Handlers
  app.querySelectorAll('[data-action="download-rapport"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const taskId = btn.dataset.taskId;
      const task = allTasks.find(t => t.id === taskId);
      if (!task) return;
      const originalText = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="inline-block animate-spin h-3.5 w-3.5 border-2 border-white/60 border-t-white rounded-full"></span> Generating...`;
      try {
        const techName = task.technician_name_snapshot || task.profiles?.full_name || '';
        await downloadRapportDocx(task, techName);
        showToast('Rapport (.docx) downloaded successfully', 'success');
      } catch (err) {
        showToast(err.message || 'Could not generate Rapport', 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = originalText;
      }
    });
  });

  app.querySelectorAll('[data-action="download-checklist"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const taskId = btn.dataset.taskId;
      const task = allTasks.find(t => t.id === taskId);
      if (!task) return;
      const originalText = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="inline-block animate-spin h-3.5 w-3.5 border-2 border-white/60 border-t-white rounded-full"></span> Generating...`;
      try {
        const techName = task.technician_name_snapshot || task.profiles?.full_name || '';
        await downloadChecklistXlsx(task, techName);
        showToast('Checklist (.xlsx) downloaded successfully', 'success');
      } catch (err) {
        showToast(err.message || 'Could not generate Checklist', 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = originalText;
      }
    });
  });

  app.querySelectorAll('[data-action="download-both"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const taskId = btn.dataset.taskId;
      const task = allTasks.find(t => t.id === taskId);
      if (!task) return;
      const originalText = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="inline-block animate-spin h-3.5 w-3.5 border-2 border-white/60 border-t-white rounded-full"></span> Bundling...`;
      try {
        const techName = task.technician_name_snapshot || task.profiles?.full_name || '';
        const mode = await downloadPmDocuments(task, techName);
        showToast(
          mode === 'zip'
            ? 'Documents downloaded as a ZIP archive'
            : 'Documents downloaded — check your browser downloads',
          'success'
        );
      } catch (err) {
        showToast(err.message || 'Could not generate documents', 'error');
      } finally {
        btn.disabled = false;
        btn.innerHTML = originalText;
      }
    });
  });
}

init();
