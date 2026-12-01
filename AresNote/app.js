(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const storage = window.AresStorage;

  const DEFAULT_CLIENTS = ['Super São José', 'Dois Irmãos', 'Geral'];
  const RESERVED_KINDS = ['Template', 'ArtTemplate', 'ArtJob', 'IntegrationConfig', 'ClientConfig', 'PostSchedule'];
  const STAGES = ['A fazer', 'Em andamento', 'Concluído'];
  const CATEGORIES = ['Encarte', 'Oferta', 'Layout'];
  const JOB_STATES = ['Aguardando', 'Processando', 'Concluído', 'Erro'];
  const READY_FIELDS = {
    produto: 'Produto',
    preco: 'Preço',
    validade: 'Validade',
    descricao: 'Descrição',
    imagem: 'Imagem'
  };
  const CELL_PATTERN = /^[A-Z]+[1-9]\d*$/i;
  const MAX_SHEET_BYTES = 5 * 1024 * 1024;
  const MAX_READY_FILE_BYTES = 15 * 1024 * 1024;
  const NOTIFY_STORAGE_KEY = 'ares-note-last-notify-date';

  // Bloqueios granulares por módulo para que envios em segundo plano não travem o Kanban.
  const locks = {
    task: false,
    templateLink: false,
    catalog: false,
    job: false,
    integration: false,
    ready: false,
    client: false,
    schedule: false
  };
  const movingIds = new Set();

  let selectedId = null;
  let draft = false;
  let dirty = false;
  let activeClient = 'Super São José';
  let activeView = 'board';

  let dragId = null;
  let touchDrag = null;
  let suppressOpen = false;

  let sheetData = null;
  let sheetLinks = {};

  let readyData = null;
  let readyRegions = [];
  let readyActiveRegionIndex = -1;
  let readyMap = {};
  let readyOverrides = {};
  let readyObjectUrl = '';
  let readyDrawing = null;
  let readyPdfDoc = null;
  let readyCurrentPage = 1;
  let readyTotalPages = 1;

  let calendarMonthDate = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  let selectedCalendarDate = toLocalDateStr(new Date());
  let alertsDismissedToday = false;

  const records = () => storage.getRecords();
  const isTemplateLink = r => r.kind === 'Template' && CATEGORIES.includes(r.title);
  const tasks = () => records().filter(r => !RESERVED_KINDS.includes(r.kind));
  const customClientRecords = () => records().filter(r => r.kind === 'ClientConfig');
  const scheduleRecords = () => records().filter(r => r.kind === 'PostSchedule');
  const artTemplates = () => records().filter(r => r.kind === 'ArtTemplate');
  const artJobs = () => records().filter(r => r.kind === 'ArtJob');
  const endpointRow = () => records().find(r => r.kind === 'IntegrationConfig');
  const endpoint = () => endpointRow()?.content || '';
  const currentTask = () => storage.findById(selectedId);

  function getClients() {
    const base = ['Super São José', 'Dois Irmãos'];
    const custom = customClientRecords()
      .map(r => String(r.title || '').trim())
      .filter(Boolean);
    const merged = [...base];
    for (const name of custom) {
      if (!merged.some(existing => existing.toLowerCase() === name.toLowerCase()) && name.toLowerCase() !== 'geral') {
        merged.push(name);
      }
    }
    merged.push('Geral');
    return merged;
  }

  const esc = s =>
    String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const groupOf = r => {
    const list = getClients();
    return list.includes(r.folder) ? r.folder : 'Geral';
  };
  const stageOf = r => (STAGES.includes(r.status) ? r.status : 'A fazer');

  function toLocalDateStr(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function parseLocalDate(dateStr) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function diffDays(fromStr, toStr) {
    const a = parseLocalDate(fromStr);
    const b = parseLocalDate(toStr);
    if (!a || !b) return null;
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  function formatShortDate(dateStr) {
    const d = parseLocalDate(dateStr);
    if (!d) return dateStr || '';
    return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
  }

  function validCanvaUrl(value) {
    try {
      const u = new URL(value);
      return u.protocol === 'https:' && (u.hostname === 'canva.com' || u.hostname.endsWith('.canva.com'));
    } catch {
      return false;
    }
  }

  function secureEndpoint(value) {
    try {
      const u = new URL(value);
      return u.protocol === 'https:' && Boolean(u.hostname) && !u.username && !u.password;
    } catch {
      return false;
    }
  }

  function formatDate(iso) {
    if (!iso) return 'Ainda não salvo';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'Atualizado recentemente';
    return new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }).format(d);
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  function notice(text, error = false) {
    $('status').textContent = text;
    $('status').classList.toggle('error', error);
  }

  function boardNotice(text, error = false) {
    $('board-message').textContent = text;
    $('board-message').classList.toggle('error', error);
  }

  /* ==========================
     Clientes dinâmicos
     ========================== */
  function syncClientSelects() {
    const allClients = getClients();
    const nonGeneral = allClients.filter(c => c !== 'Geral');
    if (!allClients.includes(activeClient)) {
      activeClient = allClients[0];
    }

    const selectSpecs = [
      { id: 'folder', list: allClients },
      { id: 'cal-client', list: allClients },
      { id: 'ready-client', list: nonGeneral },
      { id: 'catalog-client', list: nonGeneral },
      { id: 'kv-client', list: nonGeneral }
    ];

    selectSpecs.forEach(({ id, list }) => {
      const el = $(id);
      if (!el) return;
      const previous = el.value;
      el.innerHTML = list.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
      el.value = list.includes(previous) ? previous : list[0];
    });
  }

  function renderClientNav() {
    const list = getClients();
    const nav = $('client-nav');
    const allTasks = tasks();

    nav.innerHTML = list
      .map(name => {
        const icon = name === 'Geral' ? 'folder' : name === 'Super São José' ? 'store' : 'building-2';
        const count = allTasks.filter(r => groupOf(r) === name).length;
        const activeClass = name === activeClient && activeView === 'board' ? ' active' : '';
        return (
          `<button class="nav-item canva-button${activeClass}" data-client="${esc(name)}" type="button">` +
          `<i data-lucide="${icon}"></i> ${esc(name)} <span class="count">${count}</span>` +
          `</button>`
        );
      })
      .join('');

    nav.querySelectorAll('[data-client]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeClient = btn.dataset.client;
        setView('board');
      });
    });
  }

  function renderClientManageList() {
    const custom = customClientRecords();
    const container = $('client-manage-list');
    const defaultsHtml = DEFAULT_CLIENTS.map(
      name =>
        `<div class="production-row canva-card client-row">` +
        `<div><strong>${esc(name)}</strong><small>Cliente padrão</small></div>` +
        `<span class="state-pill">Padrão</span>` +
        `</div>`
    ).join('');

    const customHtml = custom
      .map(
        r =>
          `<div class="production-row canva-card client-row">` +
          `<div><strong>${esc(r.title)}</strong><small>Cadastrado em ${esc(formatDate(r.created_at))}</small></div>` +
          `<button class="small-btn danger canva-button" type="button" data-delete-client="${esc(r.__backendId)}">Remover</button>` +
          `</div>`
      )
      .join('');

    container.innerHTML = defaultsHtml + customHtml;
  }

  function openClientModal() {
    $('client-feedback').textContent = '';
    renderClientManageList();
    $('client-modal').classList.remove('hidden');
    $('new-client-name').focus();
  }

  function closeClientModal() {
    $('client-modal').classList.add('hidden');
  }

  /* ==========================
     Leitura de planilhas
     ========================== */
  async function parseSpreadsheetFile(file, hasHeader, { skipBlankRows = false } = {}) {
    if (!/\.(csv|tsv|xls|xlsx)$/i.test(file.name)) {
      throw new Error('Escolha um arquivo CSV, TSV, XLS ou XLSX.');
    }
    if (!file.size) {
      throw new Error('O arquivo está vazio. Escolha uma planilha com dados.');
    }
    if (file.size > MAX_SHEET_BYTES) {
      throw new Error('Arquivo muito grande: limite de 5 MB.');
    }
    if (!window.XLSX) {
      throw new Error('Leitor de planilhas indisponível. Recarregue e tente novamente.');
    }

    const book = window.XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const sheet = book.Sheets[book.SheetNames[0]];
    if (!sheet) {
      throw new Error('A planilha não contém abas legíveis.');
    }

    const matrix = window.XLSX.utils
      .sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: !skipBlankRows })
      .map(row => row.map(v => String(v ?? '')));

    const width = Math.max(0, ...matrix.map(row => row.length));
    if (!width || !matrix.some(row => row.some(v => v.trim()))) {
      throw new Error('A planilha está vazia. Inclua dados e tente novamente.');
    }

    const firstDataRow = hasHeader ? 1 : 0;
    if (matrix.length <= firstDataRow) {
      throw new Error(
        'Não há linhas de dados. Desmarque “Usar a primeira linha como cabeçalho” se a primeira linha contém valores.'
      );
    }
    if (matrix.length > 501) {
      throw new Error('Importe até 500 linhas por planilha.');
    }

    const headers = Array.from(
      { length: width },
      (_, i) => (hasHeader ? matrix[0]?.[i]?.trim() : '') || `Coluna ${window.XLSX.utils.encode_col(i)}`
    );

    return { name: file.name, matrix, headers, width, firstDataRow };
  }

  /* ==========================
     Templates rápidos (links Canva)
     ========================== */
  function renderTemplates() {
    const grid = $('template-grid');
    CATEGORIES.forEach(category => {
      const slug = category.toLowerCase();
      let card = grid.querySelector(`[data-template="${category}"]`);
      if (!card) {
        card = document.createElement('article');
        card.className = 'template-card canva-card';
        card.dataset.template = category;
        card.innerHTML =
          `<h3>${esc(category)}</h3>` +
          `<label for="template-${slug}">Link do Canva</label>` +
          `<input id="template-${slug}" class="canva-input" type="url" placeholder="https://www.canva.com/design/..." aria-describedby="feedback-${slug}">` +
          `<div class="template-actions">` +
          `<button class="small-btn primary canva-button" type="button">Salvar link</button>` +
          `<a class="small-btn canva-link" target="_blank" rel="noopener noreferrer" aria-disabled="true">Abrir template</a>` +
          `</div>` +
          `<p class="template-feedback" id="feedback-${slug}" role="status"></p>`;
        grid.append(card);
        card.querySelector('button').addEventListener('click', () => saveTemplateLink(category, card));
      }

      const record = records().find(r => isTemplateLink(r) && r.title === category);
      const input = card.querySelector('input');
      if (document.activeElement !== input) {
        input.value = record?.content || '';
      }

      const link = card.querySelector('a');
      if (record && validCanvaUrl(record.content)) {
        link.href = record.content;
        link.removeAttribute('aria-disabled');
      } else {
        link.removeAttribute('href');
        link.setAttribute('aria-disabled', 'true');
      }
    });
  }

  async function saveTemplateLink(category, card) {
    const input = card.querySelector('input');
    const button = card.querySelector('button');
    const feedback = card.querySelector('.template-feedback');
    const url = input.value.trim();

    if (!validCanvaUrl(url)) {
      feedback.textContent = 'Insira um link https://www.canva.com válido.';
      return;
    }
    if (!storage.isReady() || locks.templateLink) {
      feedback.textContent = 'Aguarde o carregamento ou outra operação terminar.';
      return;
    }

    const existing = records().find(r => isTemplateLink(r) && r.title === category);
    if (!existing && storage.atCapacity()) {
      feedback.textContent = 'Limite de itens atingido.';
      return;
    }

    locks.templateLink = true;
    button.disabled = true;
    button.textContent = 'Salvando...';
    feedback.textContent = '';

    const now = new Date().toISOString();
    try {
      const result = existing
        ? await storage.update({ ...existing, content: url, updated_at: now })
        : await storage.create({
            title: category,
            content: url,
            kind: 'Template',
            folder: 'Geral',
            favorite: false,
            created_at: now,
            updated_at: now,
            status: 'A fazer'
          });

      feedback.textContent = result.isOk
        ? 'Link salvo. A equipe já pode abrir o template.'
        : 'Não foi possível salvar o link.';

      if (result.isOk) {
        const link = card.querySelector('a');
        link.href = url;
        link.removeAttribute('aria-disabled');
      }
    } catch {
      feedback.textContent = 'Não foi possível salvar o link.';
    } finally {
      locks.templateLink = false;
      button.disabled = false;
      button.textContent = 'Salvar link';
    }
  }

  /* ==========================
     Calendário de Postagens e Avisos
     ========================== */
  function parseSchedulePayload(r) {
    try {
      const obj = JSON.parse(r?.content || '{}');
      return obj && typeof obj === 'object' ? obj : {};
    } catch {
      return {};
    }
  }

  function getCalendarItems() {
    const todayStr = toLocalDateStr(new Date());

    const schedules = scheduleRecords().map(r => {
      const meta = parseSchedulePayload(r);
      const postDate = meta.post_date || '';
      const remindDays = Number.isFinite(Number(meta.remind_days)) ? Number(meta.remind_days) : 7;
      const posted = (meta.post_status || r.status) === 'Postado';
      return {
        source: 'schedule',
        id: r.__backendId,
        record: r,
        title: r.title || 'Projeto sem título',
        client: groupOf(r),
        postDate,
        remindDays,
        posted,
        notes: meta.notes || '',
        stageLabel: posted ? 'Postado' : 'Projeto pronto'
      };
    });

    const taskSchedules = tasks()
      .filter(r => Boolean(r.post_date))
      .map(r => ({
        source: 'task',
        id: r.__backendId,
        record: r,
        title: r.title || 'Tarefa sem título',
        client: groupOf(r),
        postDate: r.post_date,
        remindDays: Number.isFinite(Number(r.remind_days)) ? Number(r.remind_days) : 7,
        posted: Boolean(r.post_posted),
        notes: r.content || '',
        stageLabel: stageOf(r)
      }));

    return [...schedules, ...taskSchedules]
      .filter(item => Boolean(parseLocalDate(item.postDate)))
      .map(item => {
        const daysLeft = diffDays(todayStr, item.postDate);
        let state = 'far';
        let label = `Faltam ${daysLeft} dias`;

        if (item.posted) {
          state = 'posted';
          label = 'Postado';
        } else if (daysLeft < 0) {
          state = 'urgent';
          label = `Atrasado (${Math.abs(daysLeft)}d)`;
        } else if (daysLeft === 0) {
          state = 'urgent';
          label = 'Postar hoje!';
        } else if (daysLeft <= item.remindDays) {
          state = 'soon';
          label = daysLeft === 1 ? 'Falta 1 dia (aviso)' : `Faltam ${daysLeft} dias (aviso)`;
        }

        const isAlert = !item.posted && daysLeft <= item.remindDays;
        return { ...item, daysLeft, state, label, isAlert };
      })
      .sort((a, b) => a.postDate.localeCompare(b.postDate));
  }

  async function markCalendarItemPosted(item) {
    if (!item || !storage.isReady() || locks.schedule) return;
    locks.schedule = true;
    const now = new Date().toISOString();
    try {
      if (item.source === 'schedule') {
        const meta = parseSchedulePayload(item.record);
        await storage.update({
          ...item.record,
          status: 'Postado',
          updated_at: now,
          content: JSON.stringify({ ...meta, post_status: 'Postado' })
        });
      } else {
        await storage.update({
          ...item.record,
          post_posted: true,
          status: 'Concluído',
          updated_at: now
        });
      }
      boardNotice(`"${item.title}" marcado como postado.`);
    } finally {
      locks.schedule = false;
    }
  }

  function maybeTriggerBrowserNotification(alerts) {
    if (!('Notification' in window) || Notification.permission !== 'granted' || !alerts.length) return;
    const todayStr = toLocalDateStr(new Date());
    try {
      if (localStorage.getItem(NOTIFY_STORAGE_KEY) === todayStr) return;
      localStorage.setItem(NOTIFY_STORAGE_KEY, todayStr);
      const first = alerts[0];
      const body =
        alerts.length === 1
          ? `${first.title} (${first.client}) — ${first.label}`
          : `${alerts.length} projetos próximos da postagem. Próximo: ${first.title} (${first.label}).`;
      new Notification('Ares Note — Aviso de Postagem', { body });
    } catch {
      // Ignora caso o navegador bloqueie Notification em contexto restrito.
    }
  }

  function renderAlerts() {
    const items = getCalendarItems();
    const alerts = items.filter(i => i.isAlert);

    const sideBadge = $('calendar-alert-count');
    const topPill = $('topbar-alert-pill');
    sideBadge.textContent = String(alerts.length);
    sideBadge.classList.toggle('hidden', alerts.length === 0);
    topPill.textContent = String(alerts.length);
    topPill.classList.toggle('hidden', alerts.length === 0);

    const banner = $('post-alerts-banner');
    if (!alerts.length || alertsDismissedToday) {
      banner.classList.add('hidden');
      banner.replaceChildren();
    } else {
      banner.classList.remove('hidden');
      banner.innerHTML =
        `<div class="alerts-banner-head">` +
        `<strong><i data-lucide="bell-ring"></i> ${alerts.length} aviso${alerts.length === 1 ? '' : 's'} de postagem ativo${alerts.length === 1 ? '' : 's'}</strong>` +
        `<div class="alert-item-actions">` +
        `<button class="small-btn canva-button" type="button" data-open-calendar>Ver calendário</button>` +
        `<button class="small-btn canva-button" type="button" data-dismiss-alerts>Ocultar agora</button>` +
        `</div>` +
        `</div>` +
        `<div class="alerts-banner-list">` +
        alerts
          .slice(0, 5)
          .map(
            item =>
              `<div class="alert-item">` +
              `<div>` +
              `<span class="schedule-badge ${item.state}">${esc(item.label)}</span>` +
              `<strong>${esc(item.title)}</strong> · ${esc(item.client)} · ${esc(formatShortDate(item.postDate))}` +
              `</div>` +
              `<div class="alert-item-actions">` +
              `<button class="small-btn primary canva-button" type="button" data-mark-posted="${esc(item.source)}:${esc(item.id)}">Marcar postado</button>` +
              `</div>` +
              `</div>`
          )
          .join('') +
        `</div>`;

      banner.querySelector('[data-open-calendar]')?.addEventListener('click', () => setView('calendar'));
      banner.querySelector('[data-dismiss-alerts]')?.addEventListener('click', () => {
        alertsDismissedToday = true;
        renderAlerts();
      });
      banner.querySelectorAll('[data-mark-posted]').forEach(btn => {
        btn.addEventListener('click', () => {
          const [source, id] = btn.dataset.markPosted.split(':');
          const found = items.find(x => x.source === source && x.id === id);
          if (found) markCalendarItemPosted(found);
        });
      });
    }

    maybeTriggerBrowserNotification(alerts);
    refreshIcons();
  }

  function renderCalendar() {
    const items = getCalendarItems();
    const year = calendarMonthDate.getFullYear();
    const month = calendarMonthDate.getMonth();
    const todayStr = toLocalDateStr(new Date());

    $('cal-month-label').textContent = new Intl.DateTimeFormat('pt-BR', {
      month: 'long',
      year: 'numeric'
    }).format(calendarMonthDate);

    const firstDay = new Date(year, month, 1);
    const startOffset = firstDay.getDay();
    const gridStart = new Date(year, month, 1 - startOffset);

    const cells = [];
    for (let i = 0; i < 42; i++) {
      const dayDate = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const dateStr = toLocalDateStr(dayDate);
      const isOutside = dayDate.getMonth() !== month;
      const isToday = dateStr === todayStr;
      const isSelected = dateStr === selectedCalendarDate;
      const dayItems = items.filter(it => it.postDate === dateStr);

      const pillsHtml = dayItems
        .map(it => {
          const cls = it.posted ? ' posted' : it.state === 'soon' ? ' soon' : '';
          return `<button type="button" class="calendar-pill${cls}" data-cal-item="${esc(it.source)}:${esc(it.id)}" title="${esc(it.title)} (${esc(it.client)}) — ${esc(it.label)}">${esc(it.title)}</button>`;
        })
        .join('');

      cells.push(
        `<div class="calendar-day${isOutside ? ' outside' : ''}${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}" data-cal-day="${dateStr}" role="button" tabindex="0" aria-label="Dia ${formatShortDate(dateStr)}">` +
        `<span class="calendar-day-num">${dayDate.getDate()}</span>` +
        pillsHtml +
        `</div>`
      );
    }

    const grid = $('calendar-grid');
    grid.innerHTML = cells.join('');

    grid.querySelectorAll('[data-cal-day]').forEach(dayEl => {
      dayEl.addEventListener('click', e => {
        if (e.target.closest('[data-cal-item]')) return;
        selectedCalendarDate = dayEl.dataset.calDay;
        if (!$('cal-edit-id').value) {
          $('cal-date').value = selectedCalendarDate;
        }
        renderCalendar();
      });
    });

    grid.querySelectorAll('[data-cal-item]').forEach(pill => {
      pill.addEventListener('click', e => {
        e.stopPropagation();
        const [source, id] = pill.dataset.calItem.split(':');
        if (source === 'schedule') {
          loadScheduleIntoForm(id);
        } else {
          openItem(id);
        }
      });
    });

    const upcomingEl = $('calendar-upcoming');
    const ordered = items.slice().sort((a, b) => Number(a.posted) - Number(b.posted) || a.postDate.localeCompare(b.postDate));

    upcomingEl.innerHTML = ordered.length
      ? ordered
          .map(item => {
            const actionButtons =
              item.source === 'schedule'
                ? `<button class="small-btn canva-button" type="button" data-edit-schedule="${esc(item.id)}">Editar</button>` +
                  `${!item.posted ? `<button class="small-btn primary canva-button" type="button" data-post-item="${esc(item.source)}:${esc(item.id)}">Marcar postado</button>` : ''}` +
                  `<button class="small-btn danger canva-button" type="button" data-delete-schedule="${esc(item.id)}">Excluir</button>`
                : `<button class="small-btn canva-button" type="button" data-open-task="${esc(item.id)}">Abrir tarefa</button>` +
                  `${!item.posted ? `<button class="small-btn primary canva-button" type="button" data-post-item="${esc(item.source)}:${esc(item.id)}">Marcar postado</button>` : ''}`;

            return (
              `<article class="production-row canva-card">` +
              `<span class="schedule-badge ${item.state}">${esc(item.label)}</span>` +
              `<strong>${esc(item.title)}</strong>` +
              `<small>${esc(item.client)} · Postagem: ${esc(formatShortDate(item.postDate))} · ${esc(item.stageLabel)} · Aviso ${item.remindDays}d antes</small>` +
              `${item.notes ? `<small>${esc(item.notes)}</small>` : ''}` +
              `<div>${actionButtons}</div>` +
              `</article>`
            );
          })
          .join('')
      : '<p>Nenhum projeto agendado no calendário ainda.</p>';

    upcomingEl.querySelectorAll('[data-edit-schedule]').forEach(btn =>
      btn.addEventListener('click', () => loadScheduleIntoForm(btn.dataset.editSchedule))
    );
    upcomingEl.querySelectorAll('[data-open-task]').forEach(btn =>
      btn.addEventListener('click', () => openItem(btn.dataset.openTask))
    );
    upcomingEl.querySelectorAll('[data-post-item]').forEach(btn =>
      btn.addEventListener('click', () => {
        const [source, id] = btn.dataset.postItem.split(':');
        const found = items.find(x => x.source === source && x.id === id);
        if (found) markCalendarItemPosted(found);
      })
    );
    upcomingEl.querySelectorAll('[data-delete-schedule]').forEach(btn =>
      btn.addEventListener('click', async () => {
        const r = storage.findById(btn.dataset.deleteSchedule);
        if (!r || locks.schedule) return;
        locks.schedule = true;
        btn.disabled = true;
        try {
          await storage.remove(r);
          $('cal-feedback').textContent = 'Agendamento removido.';
        } finally {
          locks.schedule = false;
        }
      })
    );
  }

  function loadScheduleIntoForm(id) {
    const r = storage.findById(id);
    if (!r) return;
    const meta = parseSchedulePayload(r);
    $('cal-edit-id').value = r.__backendId;
    $('cal-title').value = r.title || '';
    $('cal-client').value = groupOf(r);
    $('cal-date').value = meta.post_date || '';
    $('cal-remind').value = String(meta.remind_days ?? 7);
    $('cal-status').value = meta.post_status || r.status || 'Agendado';
    $('cal-notes').value = meta.notes || '';
    $('cal-cancel').classList.remove('hidden');
    $('cal-title').focus();
  }

  function resetScheduleForm() {
    $('schedule-form').reset();
    $('cal-edit-id').value = '';
    $('cal-client').value = activeClient;
    $('cal-date').value = selectedCalendarDate || toLocalDateStr(new Date());
    $('cal-remind').value = '7';
    $('cal-status').value = 'Agendado';
    $('cal-cancel').classList.add('hidden');
  }

  function setView(viewName) {
    activeView = viewName === 'calendar' ? 'calendar' : 'board';
    $('board-view').classList.toggle('hidden', activeView !== 'board');
    $('calendar-view').classList.toggle('hidden', activeView !== 'calendar');
    $('view-board-btn').classList.toggle('active', activeView === 'board');
    $('view-calendar-btn').classList.toggle('active', activeView === 'calendar');
    $('breadcrumb').textContent = activeView === 'calendar' ? 'Calendário de postagens' : activeClient;

    renderClientNav();
    if (activeView === 'calendar') {
      if (!$('cal-date').value) $('cal-date').value = selectedCalendarDate;
      renderCalendar();
    } else {
      renderBoard();
    }
    refreshIcons();
  }

  /* ==========================
     Gamificação e Quadro Kanban
     ========================== */
  function renderGame() {
    const clientList = getClients();
    const stats = clientList.map(name => {
      const list = tasks().filter(r => groupOf(r) === name);
      const started = list.filter(r => stageOf(r) === 'Em andamento').length;
      const done = list.filter(r => stageOf(r) === 'Concluído').length;
      return { name, total: list.length, started, done, points: started * 5 + done * 10 };
    });

    const active = stats.find(s => s.name === activeClient) || stats[0];
    $('game-client').textContent = active.name;
    $('game-score').innerHTML = `${active.points} <small>pontos · ${active.done} concluída${active.done === 1 ? '' : 's'}</small>`;

    const missions = [
      { name: 'Primeiros passos', description: 'Cadastre 3 tarefas', value: active.total, target: 3 },
      { name: 'Em movimento', description: 'Tenha 2 tarefas em andamento', value: active.started, target: 2 },
      { name: 'Entrega feita', description: 'Conclua 1 tarefa', value: active.done, target: 1 },
      { name: 'Ritmo de campanha', description: 'Conclua 5 tarefas', value: active.done, target: 5 }
    ];

    $('mission-list').innerHTML = missions
      .map(m => {
        const current = Math.min(m.value, m.target);
        const pct = Math.min(100, (m.value / m.target) * 100);
        return (
          `<div class="mission-row canva-card ${m.value >= m.target ? 'done' : ''}">` +
          `<strong>${m.value >= m.target ? '✓ ' : ''}${m.name}</strong>` +
          `<span>${m.description} · ${current}/${m.target}</span>` +
          `<div class="mission-track canva-progress" role="progressbar" aria-label="${m.name}" aria-valuemin="0" aria-valuemax="${m.target}" aria-valuenow="${current}">` +
          `<i style="width:${pct}%"></i>` +
          `</div>` +
          `</div>`
        );
      })
      .join('');

    $('rank-list').innerHTML = stats
      .sort((a, b) => b.points - a.points || b.done - a.done || a.name.localeCompare(b.name, 'pt-BR'))
      .map(
        (s, i) =>
          `<div class="rank-row canva-card ${s.name === activeClient ? 'current' : ''}">` +
          `<strong>${i + 1}º · ${esc(s.name)}</strong>` +
          `<span>${s.done} concluída${s.done === 1 ? '' : 's'}</span>` +
          `<b>${s.points} pts</b>` +
          `</div>`
      )
      .join('');
  }

  function renderBoard() {
    syncClientSelects();
    renderClientNav();

    if (activeView === 'board') {
      $('breadcrumb').textContent = activeClient;
    }
    $('board-title').textContent = activeClient;
    renderGame();
    renderTemplates();

    const query = $('search').value.trim().toLocaleLowerCase('pt-BR');
    const visible = tasks().filter(
      r =>
        groupOf(r) === activeClient &&
        (!query ||
          [r.title, r.content, r.kind, r.folder].some(v =>
            String(v || '').toLocaleLowerCase('pt-BR').includes(query)
          ))
    );

    $('board-subtitle').textContent = query
      ? `${visible.length} resultado${visible.length === 1 ? '' : 's'} para sua busca.`
      : 'Acompanhe tarefas e documentos em cada etapa.';

    const todayStr = toLocalDateStr(new Date());

    $('board').innerHTML = STAGES.map(stageName => {
      const items = visible
        .filter(r => stageOf(r) === stageName)
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));

      const cardsHtml = items.length
        ? items
            .map(r => {
              const badge = CATEGORIES.includes(r.kind)
                ? esc(r.kind.toUpperCase())
                : r.kind === 'Documento'
                ? 'DOCUMENTO'
                : 'TAREFA';
              const icon = r.kind === 'Documento' ? 'file-text' : 'check-square';
              const optionsHtml = STAGES.map(
                t => `<option value="${esc(t)}" ${stageOf(r) === t ? 'selected' : ''}>${esc(t)}</option>`
              ).join('');

              let postChip = '';
              if (r.post_date) {
                const days = diffDays(todayStr, r.post_date);
                const statusText = r.post_posted
                  ? 'Postado'
                  : days === 0
                  ? 'Postar hoje!'
                  : days < 0
                  ? `Atrasado ${Math.abs(days)}d`
                  : `em ${days}d`;
                postChip = `<div class="card-post-chip"><i data-lucide="calendar"></i> Postagem: ${esc(formatShortDate(r.post_date))} (${esc(statusText)})</div>`;
              }

              return (
                `<article class="task-card canva-card" data-id="${esc(r.__backendId)}" draggable="true" tabindex="0" role="button" aria-label="Abrir ${esc(r.title || 'Sem título')}. Arraste para mudar de etapa ou use o seletor.">` +
                `<div class="card-top">` +
                `<span class="type-tag"><i data-lucide="${icon}"></i>${badge}</span>` +
                `${r.favorite ? '<span class="card-star" aria-label="Favorito">★</span>' : ''}` +
                `</div>` +
                `<h3>${esc(r.title || 'Sem título')}</h3>` +
                `<p class="card-preview">${esc(r.content?.trim() || 'Sem detalhes adicionados.')}</p>` +
                postChip +
                `<div class="card-foot">` +
                `<span>${esc(formatDate(r.updated_at))}</span>` +
                `<select class="move-control canva-dropdown" data-move="${esc(r.__backendId)}" aria-label="Mover ${esc(r.title || 'Sem título')} para outra etapa">${optionsHtml}</select>` +
                `</div>` +
                `</article>`
              );
            })
            .join('')
        : '<p class="column-empty">Nenhum item nesta etapa.</p>';

      return (
        `<section class="column canva-panel" data-status="${esc(stageName)}" aria-label="${esc(stageName)}">` +
        `<div class="column-header"><span class="dot"></span><h2>${esc(stageName)}</h2><span class="column-count">${items.length}</span></div>` +
        `<div class="cards">${cardsHtml}</div>` +
        `<button class="add-card canva-button" type="button" data-add="${esc(stageName)}"><i data-lucide="plus"></i> Adicionar tarefa</button>` +
        `</section>`
      );
    }).join('');

    $('board')
      .querySelectorAll('[data-id]')
      .forEach(el => {
        el.addEventListener('click', e => {
          if (suppressOpen || e.target.closest('[data-move]')) return;
          openItem(el.dataset.id);
        });
        el.addEventListener('keydown', e => {
          if (e.target === el && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            openItem(el.dataset.id);
          }
        });
      });

    $('board')
      .querySelectorAll('[data-move]')
      .forEach(el => el.addEventListener('change', () => moveItem(el.dataset.move, el.value, el)));

    $('board')
      .querySelectorAll('[data-add]')
      .forEach(el => el.addEventListener('click', () => newPage(el.dataset.add)));

    refreshIcons();
  }

  /* ==========================
     Editor lateral de tarefas
     ========================== */
  function clearAttachments() {
    $('attachment-input').value = '';
    $('attachment-list').replaceChildren();
  }

  function renderAttachments() {
    const list = $('attachment-list');
    list.replaceChildren();
    const urls = $('content').value.match(/https:\/\/[^\s<>"']+/g) || [];
    urls.forEach((url, index) => {
      const row = document.createElement('div');
      row.className = 'file-item canva-card';
      const link = document.createElement('a');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'canva-link';
      link.textContent = `Abrir link ${index + 1}: ${url}`;
      row.append(link);
      list.append(row);
    });
  }

  function openPanel() {
    $('editor-overlay').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    $('title').focus();
  }

  function closePanel() {
    if (locks.task) return;
    if (dirty) {
      notice('Salve as alterações antes de fechar.', true);
      return;
    }
    $('editor-overlay').classList.add('hidden');
    document.body.style.overflow = '';
    selectedId = null;
    draft = false;
    clearAttachments();
    notice('');
  }

  function openItem(id) {
    if (!$('editor-overlay').classList.contains('hidden') && dirty) {
      notice('Salve as alterações antes de abrir outro item.', true);
      return;
    }
    const r = storage.findById(id);
    if (!r) return;

    syncClientSelects();
    clearAttachments();
    selectedId = id;
    draft = false;
    dirty = false;

    $('title').value = r.title || '';
    $('content').value = r.content || '';
    renderAttachments();
    $('kind').value = ['Documento', ...CATEGORIES].includes(r.kind) ? r.kind : 'Nota';
    $('folder').value = groupOf(r);
    $('item-status').value = stageOf(r);
    $('post-date').value = r.post_date || '';
    $('remind-days').value = String(r.remind_days ?? 7);
    $('updated-label').textContent = formatDate(r.updated_at);
    $('editor-heading').textContent = r.kind === 'Documento' ? 'EDITAR DOCUMENTO' : 'EDITAR TAREFA';

    $('favorite-btn').classList.remove('hidden');
    $('delete-btn').classList.remove('hidden');
    $('favorite-btn').classList.toggle('favorite-on', Boolean(r.favorite));
    $('favorite-btn').querySelector('span').textContent = r.favorite ? 'Favorito' : 'Favoritar';

    notice('');
    openPanel();
  }

  function newPage(initialStage = 'A fazer') {
    if (!$('editor-overlay').classList.contains('hidden') && dirty) {
      notice('Salve as alterações antes de criar outra tarefa.', true);
      return;
    }
    syncClientSelects();
    clearAttachments();
    selectedId = null;
    draft = true;
    dirty = false;

    $('title').value = '';
    $('content').value = '';
    $('kind').value = 'Nota';
    $('folder').value = activeClient;
    $('item-status').value = initialStage;
    $('post-date').value = '';
    $('remind-days').value = '7';
    $('updated-label').textContent = 'Ainda não salvo';
    $('editor-heading').textContent = 'NOVA TAREFA';
    $('favorite-btn').classList.add('hidden');
    $('delete-btn').classList.add('hidden');

    notice('');
    openPanel();
  }

  async function saveTask() {
    if (locks.task || !storage.isReady()) {
      if (!storage.isReady()) notice('Aguarde o carregamento dos dados.', true);
      return;
    }
    const wasDraft = draft;
    const previous = currentTask();
    if (!wasDraft && !previous) return;

    if (wasDraft && storage.atCapacity()) {
      notice('Limite de 999 itens atingido. Exclua um item para criar outro.', true);
      return;
    }

    const now = new Date().toISOString();
    const postDate = $('post-date').value.trim();
    const remindDays = Number($('remind-days').value || 7);

    const data = {
      title: $('title').value.trim() || 'Sem título',
      content: $('content').value,
      kind: $('kind').value,
      folder: $('folder').value,
      favorite: previous?.favorite || false,
      created_at: previous?.created_at || now,
      updated_at: now,
      status: $('item-status').value,
      post_date: postDate,
      remind_days: remindDays,
      post_posted: postDate ? (previous?.post_date === postDate ? Boolean(previous?.post_posted) : false) : false
    };

    locks.task = true;
    $('save-btn').disabled = true;
    $('save-btn').querySelector('span').textContent = 'Salvando...';
    notice('Salvando tarefa...');

    try {
      const result = wasDraft
        ? await storage.create(data)
        : await storage.update({ ...previous, ...data });

      if (!result.isOk) {
        notice('Não foi possível salvar. Tente novamente.', true);
        return;
      }

      dirty = false;
      draft = false;
      selectedId = null;
      activeClient = data.folder;

      $('editor-overlay').classList.add('hidden');
      document.body.style.overflow = '';
      $('title').value = '';
      $('content').value = '';
      $('kind').value = 'Nota';
      $('item-status').value = 'A fazer';
      $('post-date').value = '';
      $('remind-days').value = '7';
      $('updated-label').textContent = 'Ainda não salvo';
      clearAttachments();

      renderAll();
      boardNotice('Tarefa salva com sucesso.');
    } catch {
      notice('Não foi possível salvar. Tente novamente.', true);
    } finally {
      locks.task = false;
      $('save-btn').disabled = false;
      $('save-btn').querySelector('span').textContent = 'Salvar';
      if ($('editor-overlay').classList.contains('hidden')) notice('');
    }
  }

  async function moveItem(id, to, control) {
    const r = storage.findById(id);
    if (!r || !STAGES.includes(to) || !storage.isReady() || movingIds.has(id)) {
      if (control) renderBoard();
      return;
    }
    if (stageOf(r) === to) {
      if (control) control.value = to;
      return;
    }

    const previous = { ...r };
    movingIds.add(id);
    storage.setPendingMove(id);
    if (control) control.disabled = true;

    r.status = to;
    r.updated_at = new Date().toISOString();
    renderBoard();
    boardNotice('Movendo tarefa...');

    try {
      const result = await storage.update({ ...previous, status: to, updated_at: r.updated_at });
      if (!result.isOk) {
        Object.assign(storage.findById(id) || r, previous);
        renderBoard();
      }
      boardNotice(result.isOk ? 'Tarefa movida com sucesso.' : 'Não foi possível mover a tarefa.', !result.isOk);
    } catch {
      Object.assign(storage.findById(id) || r, previous);
      renderBoard();
      boardNotice('Não foi possível mover a tarefa.', true);
    } finally {
      storage.setPendingMove(null);
      movingIds.delete(id);
      if (control && control.isConnected) control.disabled = false;
    }
  }

  async function toggleFavorite() {
    const r = currentTask();
    if (!r || locks.task || !storage.isReady()) return;

    locks.task = true;
    $('favorite-btn').disabled = true;
    const nextFav = !r.favorite;

    try {
      const result = await storage.update({
        ...r,
        favorite: nextFav,
        updated_at: new Date().toISOString()
      });
      if (!result.isOk) {
        notice('Não foi possível atualizar o favorito.', true);
      } else {
        $('favorite-btn').classList.toggle('favorite-on', nextFav);
        $('favorite-btn').querySelector('span').textContent = nextFav ? 'Favorito' : 'Favoritar';
        notice(nextFav ? 'Adicionado aos favoritos.' : 'Removido dos favoritos.');
      }
    } catch {
      notice('Não foi possível atualizar o favorito.', true);
    } finally {
      locks.task = false;
      $('favorite-btn').disabled = false;
    }
  }

  async function removeTask() {
    const r = currentTask();
    if (!r || locks.task || !storage.isReady()) return;

    locks.task = true;
    $('confirm-delete').disabled = true;
    $('confirm-delete').textContent = 'Excluindo...';

    try {
      const result = await storage.remove(r);
      $('confirm-modal').classList.add('hidden');
      if (!result.isOk) {
        notice('Não foi possível excluir o item.', true);
        return;
      }
      dirty = false;
      draft = false;
      selectedId = null;
      $('editor-overlay').classList.add('hidden');
      document.body.style.overflow = '';
      boardNotice('Item excluído.');
    } catch {
      $('confirm-modal').classList.add('hidden');
      notice('Não foi possível excluir o item.', true);
    } finally {
      locks.task = false;
      $('confirm-delete').disabled = false;
      $('confirm-delete').textContent = 'Excluir item';
    }
  }

  /* ==========================
     Drag & drop (desktop e touch)
     ========================== */
  function clearDrag() {
    document.querySelectorAll('.dragging, .drag-over').forEach(el => el.classList.remove('dragging', 'drag-over'));
    $('board').classList.remove('is-dragging');
    document.querySelector('.drag-ghost')?.remove();
    dragId = null;
    touchDrag = null;
  }

  function highlightColumn(column) {
    document.querySelectorAll('.column.drag-over').forEach(el => el.classList.remove('drag-over'));
    if (column) column.classList.add('drag-over');
  }

  function bindBoardDragAndDrop() {
    const board = $('board');

    board.addEventListener('dragstart', e => {
      const card = e.target.closest('.task-card');
      if (!card || e.target.closest('select') || !storage.isReady() || movingIds.has(card.dataset.id)) {
        e.preventDefault();
        return;
      }
      dragId = card.dataset.id;
      card.classList.add('dragging');
      board.classList.add('is-dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragId);
    });

    board.addEventListener('dragover', e => {
      if (!dragId) return;
      const col = e.target.closest('.column');
      if (col) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        highlightColumn(col);
      }
    });

    board.addEventListener('dragleave', e => {
      if (!dragId) return;
      const col = e.target.closest('.column');
      if (col && !col.contains(e.relatedTarget)) col.classList.remove('drag-over');
    });

    board.addEventListener('drop', e => {
      if (!dragId) return;
      e.preventDefault();
      const id = dragId;
      const to = e.target.closest('.column')?.dataset.status;
      clearDrag();
      suppressOpen = true;
      setTimeout(() => {
        suppressOpen = false;
      }, 100);
      if (to) moveItem(id, to);
    });

    board.addEventListener('dragend', clearDrag);

    board.addEventListener(
      'touchstart',
      e => {
        const card = e.target.closest('.task-card');
        if (!card || e.target.closest('select') || !storage.isReady() || movingIds.has(card.dataset.id)) return;
        const t = e.changedTouches[0];
        touchDrag = { id: card.dataset.id, x: t.clientX, y: t.clientY, active: false, card };
      },
      { passive: true }
    );

    board.addEventListener(
      'touchmove',
      e => {
        if (!touchDrag) return;
        const t = e.changedTouches[0];
        if (!touchDrag.active && Math.hypot(t.clientX - touchDrag.x, t.clientY - touchDrag.y) < 12) return;
        if (!touchDrag.active) {
          touchDrag.active = true;
          dragId = touchDrag.id;
          touchDrag.card.classList.add('dragging');
          board.classList.add('is-dragging');
          const ghost = touchDrag.card.cloneNode(true);
          ghost.classList.add('drag-ghost');
          ghost.classList.remove('dragging');
          ghost.removeAttribute('id');
          ghost.style.width = `${touchDrag.card.getBoundingClientRect().width}px`;
          document.body.append(ghost);
        }
        e.preventDefault();
        const ghost = document.querySelector('.drag-ghost');
        if (ghost) {
          ghost.style.left = `${t.clientX - ghost.offsetWidth / 2}px`;
          ghost.style.top = `${t.clientY - 35}px`;
        }
        highlightColumn(document.elementFromPoint(t.clientX, t.clientY)?.closest('.column'));
      },
      { passive: false }
    );

    board.addEventListener(
      'touchend',
      e => {
        if (!touchDrag) return;
        const { active, id } = touchDrag;
        const t = e.changedTouches[0];
        const to = active ? document.elementFromPoint(t.clientX, t.clientY)?.closest('.column')?.dataset.status : null;
        clearDrag();
        if (active) {
          suppressOpen = true;
          setTimeout(() => {
            suppressOpen = false;
          }, 350);
          if (to) moveItem(id, to);
        }
      },
      { passive: true }
    );

    board.addEventListener('touchcancel', clearDrag);
  }

  /* ==========================
     Produção automatizada (templates, planilha e jobs)
     ========================== */
  const normalizedIds = value =>
    [
      ...new Set(
        value
          .split(/[,;\r\n]+/)
          .map(s => s.trim())
          .filter(Boolean)
      )
    ].join(', ');

  function savedCells(r) {
    try {
      const obj = JSON.parse(r?.content || '{}');
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
      return {};
    }
  }

  function parseCells(text, ids) {
    const links = {};
    for (const line of text
      .split(/\r?\n/)
      .map(x => x.trim())
      .filter(Boolean)) {
      const at = line.indexOf('=');
      const id = line.slice(0, at).trim();
      const cell = line.slice(at + 1).trim().toUpperCase();
      if (at < 0 || !ids.includes(id) || !CELL_PATTERN.test(cell)) {
        throw new Error(
          'Use uma linha por vínculo no formato elemento = B2; o elemento deve estar na lista acima.'
        );
      }
      links[id] = cell;
    }
    return links;
  }

  function catalogError(id, message) {
    const field = $(id);
    const error = $(`${id}-error`);
    field.setAttribute('aria-invalid', message ? 'true' : 'false');
    error.textContent = message;
    return Boolean(message);
  }

  function renderProduction() {
    syncClientSelects();
    const tpl = artTemplates().filter(r => r.folder === $('kv-client').value && r.template_status === 'Ativo');
    const previous = $('kv-template').value;

    $('kv-template').innerHTML =
      '<option value="">Selecione um template</option>' +
      tpl.map(r => `<option value="${esc(r.__backendId)}">${esc(r.title)} · ${esc(r.template_category)}</option>`).join('');

    $('kv-template').value = tpl.some(r => r.__backendId === previous) ? previous : '';

    $('catalog-list').innerHTML = artTemplates().length
      ? artTemplates()
          .map(
            r =>
              `<article class="production-row canva-card">` +
              `<strong>${esc(r.title)}</strong>` +
              `<small>${esc(r.folder)} · ${esc(r.template_category)} · <span class="state-pill">${esc(r.template_status || 'Ativo')}</span></small>` +
              `<small>ID: ${esc(r.template_id)} · Campos: ${esc(r.template_fields || 'Nenhum')}</small>` +
              `${
                validCanvaUrl(r.template_url)
                  ? `<a href="${esc(r.template_url)}" target="_blank" rel="noopener noreferrer">Abrir no Canva</a>`
                  : '<small>Link do Canva não informado ou não validado</small>'
              }` +
              `<div>` +
              `<button class="small-btn canva-button" data-edit-template="${esc(r.__backendId)}" type="button">Editar</button>` +
              `<button class="small-btn danger canva-button" data-delete-template="${esc(r.__backendId)}" type="button">Excluir</button>` +
              `</div>` +
              `</article>`
          )
          .join('')
      : '<p>Nenhum template cadastrado.</p>';

    $('art-history').innerHTML = artJobs().length
      ? artJobs()
          .slice()
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .map(r => {
            const canOpenArt =
              r.art_url && (r.template_id === 'FLAT_FILE' ? secureEndpoint(r.art_url) : validCanvaUrl(r.art_url));
            const artLabel = r.template_id === 'FLAT_FILE' ? 'Abrir / baixar encarte editado' : 'Abrir arte editável';
            const canRetry = r.job_status === 'Erro' || r.job_status === 'Aguardando';
            return (
              `<article class="production-row canva-card">` +
              `<strong>${esc(r.title)}</strong>` +
              `<small>${esc(r.folder)} · ${esc(r.template_category)} · ${esc(r.template_name)} · ${esc(formatDate(r.created_at))}</small>` +
              `<span class="state-pill">${esc(r.job_status || 'Aguardando')}</span>` +
              `${canOpenArt ? ` <a href="${esc(r.art_url)}" target="_blank" rel="noopener noreferrer">${artLabel}</a>` : ''}` +
              `${r.attachment_url ? `<small><a href="${esc(r.attachment_url)}" target="_blank" rel="noopener noreferrer">Arquivo enviado</a></small>` : ''}` +
              `${r.job_error ? `<small>${esc(r.job_error)}</small>` : ''}` +
              `<div>` +
              `<button class="small-btn canva-button" data-refresh-job="${esc(r.__backendId)}" type="button">Atualizar status</button>` +
              `${canRetry ? `<button class="small-btn canva-button" data-retry-job="${esc(r.__backendId)}" type="button">Enviar novamente</button>` : ''}` +
              `</div>` +
              `</article>`
            );
          })
          .join('')
      : '<p>Nenhuma arte gerada ainda.</p>';

    if (document.activeElement !== $('integration-endpoint')) {
      $('integration-endpoint').value = endpoint();
    }
  }

  const sheetIdentifiers = () => [
    ...new Set(
      (storage.findById($('kv-template').value)?.template_fields || '')
        .split(/[,;\r\n]+/)
        .map(s => s.trim())
        .filter(Boolean)
    )
  ];

  function validSheetCell(key) {
    if (!sheetData || !CELL_PATTERN.test(key || '')) return false;
    const pos = window.XLSX.utils.decode_cell(key.toUpperCase());
    return pos.r < sheetData.matrix.length && pos.c < sheetData.width;
  }

  function sheetValue(key) {
    if (!validSheetCell(key)) return '';
    const pos = window.XLSX.utils.decode_cell(key.toUpperCase());
    return String(sheetData.matrix[pos.r]?.[pos.c] ?? '');
  }

  function renderSheet() {
    const active = Boolean(sheetData);
    $('sheet-review').classList.toggle('hidden', !active);
    $('sheet-empty').classList.toggle('hidden', active);
    $('kv-product').required = !active;
    $('sheet-row').disabled = !active;
    if (!active) return;

    const ids = sheetIdentifiers();
    $('sheet-summary').textContent = `${sheetData.name} · ${sheetData.matrix.length} linhas · ${ids.length} elementos. Informe endereços absolutos (B2, F2) ou escolha a linha abaixo.`;

    $('sheet-mapping').innerHTML = ids.length
      ? ids
          .map(
            id =>
              `<div class="mapping-row">` +
              `<strong>${esc(id)}</strong>` +
              `<select class="canva-dropdown" data-column="${esc(id)}" aria-label="Coluna para ${esc(id)}">` +
              `<option value="">Escolha uma coluna</option>` +
              `${sheetData.headers
                .map((h, j) => `<option value="${j}">${esc(window.XLSX.utils.encode_col(j))} · ${esc(h)}</option>`)
                .join('')}` +
              `</select>` +
              `<input class="canva-input" data-map="${esc(id)}" aria-label="Endereço da célula para ${esc(id)}" placeholder="Ex.: B2" value="${esc(sheetLinks[id] || '')}" autocomplete="off">` +
              `<small data-map-value="${esc(id)}" role="status"></small>` +
              `</div>`
          )
          .join('')
      : '<p>Cadastre os identificadores dos elementos no template antes de gerar.</p>';

    const rowOptions = sheetData.matrix
      .slice(sheetData.firstDataRow)
      .map((row, idx) => {
        const realIndex = idx + sheetData.firstDataRow;
        const preview = row.slice(0, 3).join(' · ').slice(0, 70);
        return `<option value="${realIndex}">Linha ${realIndex + 1}: ${esc(preview)}</option>`;
      })
      .join('');

    $('sheet-row').innerHTML = `<option value="">Endereços fixos no template</option>${rowOptions}`;

    $('sheet-preview').innerHTML =
      `<table><thead><tr><th>Linha</th>` +
      `${sheetData.headers.map((h, j) => `<th>${esc(window.XLSX.utils.encode_col(j))} · ${esc(h)}</th>`).join('')}` +
      `</tr></thead><tbody>` +
      `${sheetData.matrix
        .slice(0, 11)
        .map(
          (row, i) =>
            `<tr><td>${i + 1}</td>${sheetData.headers.map((_, j) => `<td>${esc(row[j] ?? '')}</td>`).join('')}</tr>`
        )
        .join('')}` +
      `</tbody></table>`;

    updateSheetPreview();
  }

  function updateSheetPreview() {
    if (!sheetData) return;
    $('sheet-mapping')
      .querySelectorAll('[data-map-value]')
      .forEach(el => {
        const key = (sheetLinks[el.dataset.mapValue] || '').trim().toUpperCase();
        const valid = validSheetCell(key);
        const col = valid ? window.XLSX.utils.decode_cell(key).c : -1;
        const select = $('sheet-mapping').querySelector(`[data-column="${CSS.escape(el.dataset.mapValue)}"]`);
        if (select) select.value = col < 0 ? '' : String(col);

        if (!key) {
          el.textContent = 'Escolha uma coluna ou informe uma célula (ex.: B2).';
        } else if (!valid) {
          el.textContent = `${key}: célula fora da planilha. Confira linha e coluna.`;
        } else {
          const sampleRows = sheetData.matrix
            .slice(1, 5)
            .map((row, i) => `${window.XLSX.utils.encode_col(col)}${i + 2}: ${row[col] || '(vazio)'}`)
            .join(' · ');
          el.textContent = `${key} · ${window.XLSX.utils.encode_col(col)} · ${sheetData.headers[col]} → ${
            sheetValue(key) || '(célula vazia)'
          }${sampleRows ? ` | Prévia da coluna: ${sampleRows}` : ''}`;
        }
        el.style.color = key && !valid ? '#ff8999' : '#bdbdc2';
      });
  }

  async function sendJob(r) {
    if (!secureEndpoint(endpoint())) {
      throw new Error('Configure um endpoint HTTPS seguro antes do envio.');
    }

    const response = await fetch(endpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        job_id: r.__backendId,
        client: r.folder,
        category: r.template_category,
        source_type: r.template_id === 'FLAT_FILE' ? 'flat_file' : 'canva_template',
        template_id: r.template_id === 'FLAT_FILE' ? '' : r.template_id,
        template_url: r.template_url,
        fields: JSON.parse(r.kv_fields || '{}'),
        attachment_url: r.attachment_url || ''
      })
    });

    if (!response.ok) {
      throw new Error(`Backend retornou HTTP ${response.status}`);
    }

    const body = await response.json();
    const state = JOB_STATES.includes(body.status) ? body.status : 'Processando';
    const output = body.file_url || body.output_url || body.editable_url || '';
    const validOutput = r.template_id === 'FLAT_FILE' ? secureEndpoint(output) : validCanvaUrl(output);

    if (state === 'Concluído' && !validOutput) {
      throw new Error('Resposta sem link HTTPS válido para a arte.');
    }

    const updated = {
      ...r,
      job_status: state,
      art_url: validOutput ? output : '',
      job_error: body.error || '',
      updated_at: new Date().toISOString()
    };

    const result = await storage.update(updated);
    if (!result.isOk) {
      throw new Error('Não foi possível salvar o estado da arte.');
    }
    return state;
  }

  /* ==========================
     Upload de encarte pronto (#ready-flow)
     ========================== */
  function readyMessage(text) {
    $('ready-feedback').textContent = text;
  }

  function readySelected() {
    return Object.keys(READY_FIELDS).filter(k => $('ready-fields').querySelector(`[data-ready-check="${k}"]`)?.checked);
  }

  function readyValue(key) {
    const col = Number(readyMap[key]);
    return (
      readyOverrides[key] ??
      (readyMap[key] !== undefined && readyMap[key] !== ''
        ? String(readyData?.matrix[Number($('ready-row').value)]?.[col] ?? '')
        : '')
    );
  }

  function readyColumn(key) {
    return readyMap[key] !== undefined && readyMap[key] !== ''
      ? `${window.XLSX.utils.encode_col(Number(readyMap[key]))} · ${readyData.headers[Number(readyMap[key])]}`
      : 'Sem coluna';
  }

  function renderReady() {
    const selected = readySelected();
    $('ready-active').innerHTML = selected.map(k => `<option value="${k}">${READY_FIELDS[k]}</option>`).join('');
    $('ready-review').innerHTML = selected
      .map(
        k =>
          `<div><strong>${READY_FIELDS[k]}</strong> · ${esc(readyColumn(k))} → ${esc(readyValue(k) || '(vazio)')}` +
          `<label for="ready-override-${k}">Corrigir valor</label>` +
          `<input id="ready-override-${k}" data-ready-override="${k}" value="${esc(readyValue(k))}" aria-label="Corrigir ${READY_FIELDS[k]}"></div>`
      )
      .join('');
    renderReadyRegions();
  }

  function removeReadyRegion(index) {
    readyRegions.splice(index, 1);
    if (readyActiveRegionIndex === index) {
      readyActiveRegionIndex = -1;
    } else if (readyActiveRegionIndex > index) {
      readyActiveRegionIndex -= 1;
    }
    renderReadyRegions();
  }

  function renderReadyRegions() {
    const box = $('ready-preview');
    box.querySelectorAll('.region').forEach(el => el.remove());

    readyRegions.forEach((r, i) => {
      const regionPage = r.page || 1;
      if (regionPage !== readyCurrentPage) return;

      const el = document.createElement('div');
      el.className = `region${i === readyActiveRegionIndex ? ' active' : ''}`;
      el.title = `${READY_FIELDS[r.field]} — clique para selecionar`;
      el.setAttribute('role', 'button');
      el.tabIndex = 0;
      el.setAttribute('aria-label', `Selecionar área ${i + 1} de ${READY_FIELDS[r.field]}`);
      Object.assign(el.style, {
        left: `${r.x}%`,
        top: `${r.y}%`,
        width: `${r.w}%`,
        height: `${r.h}%`
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'region-remove';
      removeBtn.textContent = '×';
      removeBtn.setAttribute('aria-label', `Remover área ${i + 1} de ${READY_FIELDS[r.field]}`);
      removeBtn.addEventListener('click', e => {
        e.stopPropagation();
        removeReadyRegion(i);
      });

      el.addEventListener('click', e => {
        e.stopPropagation();
        readyActiveRegionIndex = i;
        if ($('ready-active').querySelector(`option[value="${r.field}"]`)) {
          $('ready-active').value = r.field;
        }
        renderReadyRegions();
      });

      el.addEventListener('keydown', e => {
        if (e.key === 'Delete' || e.key === 'Backspace') {
          e.preventDefault();
          removeReadyRegion(i);
        }
      });

      el.append(removeBtn);
      box.append(el);
    });

    $('ready-regions').innerHTML = readyRegions
      .map(
        (r, i) =>
          `<div class="region-row">` +
          `<strong>${READY_FIELDS[r.field]} ${i + 1}${readyTotalPages > 1 ? ` (pág. ${r.page || 1})` : ''}</strong>` +
          `${['x', 'y', 'w', 'h']
            .map(
              v =>
                `<label for="region-${i}-${v}">${v.toUpperCase()} %` +
                `<input id="region-${i}-${v}" data-region="${i}" data-coord="${v}" type="number" min="0" max="100" step="0.1" value="${r[v]}">` +
                `</label>`
            )
            .join('')}` +
          `<button type="button" class="small-btn canva-button" data-remove-region="${i}">Remover</button>` +
          `</div>`
      )
      .join('');
  }

  async function renderPdfPage(pageNumber) {
    if (!readyPdfDoc) return;
    const box = $('ready-preview');
    box.replaceChildren();
    const page = await readyPdfDoc.getPage(pageNumber);
    const scale = Math.min(1.5, 900 / page.getViewport({ scale: 1 }).width);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    box.append(canvas);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;

    $('ready-page-label').textContent = `Página ${readyCurrentPage} de ${readyTotalPages}`;
    $('ready-prev-page').disabled = readyCurrentPage <= 1;
    $('ready-next-page').disabled = readyCurrentPage >= readyTotalPages;
    renderReadyRegions();
  }

  async function loadReadySheet() {
    const file = $('ready-sheet').files[0];
    readyData = null;
    readyMap = {};
    $('ready-options').classList.add('hidden');
    $('ready-empty').classList.remove('hidden');
    $('ready-row').disabled = true;

    if (!file) {
      readyMessage('Carregue uma planilha para escolher as colunas.');
      return;
    }

    try {
      const parsed = await parseSpreadsheetFile(file, $('ready-header').checked, { skipBlankRows: true });
      readyData = parsed;

      $('ready-row').innerHTML = parsed.matrix
        .slice(parsed.firstDataRow)
        .map((row, i) => {
          const idx = i + parsed.firstDataRow;
          return `<option value="${idx}">Linha ${idx + 1}: ${esc(row.slice(0, 3).join(' · ').slice(0, 80))}</option>`;
        })
        .join('');
      $('ready-row').disabled = false;

      Object.keys(READY_FIELDS).forEach(k => {
        const select = $(`ready-map-${k}`);
        select.innerHTML =
          '<option value="">Selecione uma coluna</option>' +
          parsed.headers
            .map((h, i) => `<option value="${i}">${esc(window.XLSX.utils.encode_col(i))} · ${esc(h)}</option>`)
            .join('');

        const match = parsed.headers.findIndex(
          h => h.toLowerCase() === k || h.toLowerCase() === READY_FIELDS[k].toLowerCase()
        );
        readyMap[k] = match < 0 ? '' : String(match);
        select.value = readyMap[k];
      });

      readyOverrides = {};
      $('ready-options').classList.remove('hidden');
      $('ready-empty').classList.add('hidden');
      renderReady();
      readyMessage(`${parsed.headers.length} colunas disponíveis em ${file.name}. Selecione as colunas e confira os valores.`);
    } catch (err) {
      readyMessage(`Não foi possível ler a planilha: ${err.message || 'arquivo inválido ou danificado.'}`);
    }
  }

  function isAcceptedReadyFile(file) {
    const validMime = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.type);
    const validExt = /\.(png|jpe?g|webp|pdf)$/i.test(file.name);
    return file.size <= MAX_READY_FILE_BYTES && (validMime || validExt);
  }

  /* ==========================
     Modal de guia de teste
     ========================== */
  function openHelpModal() {
    $('help-modal').classList.remove('hidden');
    $('close-help').focus();
  }

  function closeHelpModal() {
    $('help-modal').classList.add('hidden');
    $('open-help').focus();
  }

  function renderAll() {
    syncClientSelects();
    renderAlerts();
    renderBoard();
    renderProduction();
    if (activeView === 'calendar') {
      renderCalendar();
    }
    if (!$('client-modal').classList.contains('hidden')) {
      renderClientManageList();
    }
  }

  /* ==========================
     Registro de eventos
     ========================== */
  function bindEvents() {
    // Troca de visão (Quadro / Calendário)
    $('view-board-btn').addEventListener('click', () => setView('board'));
    $('view-calendar-btn').addEventListener('click', () => setView('calendar'));
    $('open-calendar-shortcut').addEventListener('click', () => setView('calendar'));
    $('back-to-board').addEventListener('click', () => setView('board'));

    // Clientes
    $('open-client-modal').addEventListener('click', openClientModal);
    $('manage-clients-btn').addEventListener('click', openClientModal);
    $('close-client-modal').addEventListener('click', closeClientModal);
    $('close-client-footer').addEventListener('click', closeClientModal);
    $('client-modal').addEventListener('click', e => {
      if (e.target === $('client-modal')) closeClientModal();
    });

    $('client-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (locks.client || !storage.isReady()) return;

      const name = $('new-client-name').value.trim();
      if (!name) {
        $('client-feedback').textContent = 'Informe o nome do cliente.';
        return;
      }
      if (getClients().some(c => c.toLowerCase() === name.toLowerCase())) {
        $('client-feedback').textContent = 'Já existe um cliente com este nome.';
        return;
      }
      if (storage.atCapacity()) {
        $('client-feedback').textContent = 'Limite de 999 registros atingido.';
        return;
      }

      locks.client = true;
      $('save-client-btn').disabled = true;
      const now = new Date().toISOString();

      try {
        const result = await storage.create({
          title: name,
          content: JSON.stringify({ icon: 'building-2' }),
          kind: 'ClientConfig',
          folder: 'Geral',
          favorite: false,
          created_at: now,
          updated_at: now,
          status: 'Ativo'
        });

        if (!result.isOk) {
          $('client-feedback').textContent = 'Não foi possível cadastrar o cliente.';
          return;
        }

        $('new-client-name').value = '';
        activeClient = name;
        $('client-feedback').textContent = `Cliente "${name}" adicionado.`;
        renderAll();
      } catch {
        $('client-feedback').textContent = 'Não foi possível cadastrar o cliente.';
      } finally {
        locks.client = false;
        $('save-client-btn').disabled = false;
      }
    });

    $('client-manage-list').addEventListener('click', async e => {
      const btn = e.target.closest('[data-delete-client]');
      if (!btn || locks.client) return;
      const record = storage.findById(btn.dataset.deleteClient);
      if (!record) return;

      locks.client = true;
      btn.disabled = true;
      try {
        const result = await storage.remove(record);
        if (result.isOk) {
          $('client-feedback').textContent = `Cliente "${record.title}" removido. Tarefas existentes seguem em Geral.`;
          renderAll();
        } else {
          $('client-feedback').textContent = 'Não foi possível remover o cliente.';
        }
      } finally {
        locks.client = false;
        if (btn.isConnected) btn.disabled = false;
      }
    });

    // Calendário de postagens
    $('cal-prev-month').addEventListener('click', () => {
      calendarMonthDate = new Date(calendarMonthDate.getFullYear(), calendarMonthDate.getMonth() - 1, 1);
      renderCalendar();
    });
    $('cal-next-month').addEventListener('click', () => {
      calendarMonthDate = new Date(calendarMonthDate.getFullYear(), calendarMonthDate.getMonth() + 1, 1);
      renderCalendar();
    });
    $('cal-today').addEventListener('click', () => {
      const today = new Date();
      calendarMonthDate = new Date(today.getFullYear(), today.getMonth(), 1);
      selectedCalendarDate = toLocalDateStr(today);
      if (!$('cal-edit-id').value) $('cal-date').value = selectedCalendarDate;
      renderCalendar();
    });

    $('schedule-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (locks.schedule || !storage.isReady()) return;

      const title = $('cal-title').value.trim();
      const postDate = $('cal-date').value;
      const clientName = $('cal-client').value || activeClient;
      const remindDays = Number($('cal-remind').value || 7);
      const postStatus = $('cal-status').value || 'Agendado';
      const notes = $('cal-notes').value.trim();

      if (!title || !parseLocalDate(postDate)) {
        $('cal-feedback').textContent = 'Informe o nome do projeto e a data de postagem.';
        return;
      }

      const old = storage.findById($('cal-edit-id').value);
      if (!old && storage.atCapacity()) {
        $('cal-feedback').textContent = 'Limite de 999 registros atingido.';
        return;
      }

      locks.schedule = true;
      $('cal-save').disabled = true;
      const now = new Date().toISOString();

      const row = {
        title,
        content: JSON.stringify({
          notes,
          post_date: postDate,
          remind_days: remindDays,
          post_status: postStatus
        }),
        kind: 'PostSchedule',
        folder: clientName,
        favorite: false,
        created_at: old?.created_at || now,
        updated_at: now,
        status: postStatus
      };

      try {
        const result = old ? await storage.update({ ...old, ...row }) : await storage.create(row);
        if (!result.isOk) {
          $('cal-feedback').textContent = 'Não foi possível salvar o agendamento.';
          return;
        }
        const dt = parseLocalDate(postDate);
        if (dt) {
          calendarMonthDate = new Date(dt.getFullYear(), dt.getMonth(), 1);
          selectedCalendarDate = postDate;
        }
        resetScheduleForm();
        $('cal-feedback').textContent = 'Projeto salvo no calendário com aviso ativo.';
        renderAll();
      } finally {
        locks.schedule = false;
        $('cal-save').disabled = false;
      }
    });

    $('cal-cancel').addEventListener('click', () => {
      resetScheduleForm();
      $('cal-feedback').textContent = '';
    });

    $('enable-browser-notify').addEventListener('click', async () => {
      if (!('Notification' in window)) {
        $('cal-feedback').textContent = 'Este navegador não suporta notificações nativas.';
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission === 'granted') {
        localStorage.removeItem(NOTIFY_STORAGE_KEY);
        const alerts = getCalendarItems().filter(i => i.isAlert);
        if (alerts.length) {
          maybeTriggerBrowserNotification(alerts);
        } else {
          new Notification('Ares Note', { body: 'Avisos de postagem ativados!' });
        }
        $('cal-feedback').textContent = 'Avisos no navegador ativados.';
      } else {
        $('cal-feedback').textContent = 'Permissão de notificação não concedida pelo navegador.';
      }
    });

    // Editor de tarefas
    $('new-note').addEventListener('click', () => newPage());
    $('board-new').addEventListener('click', () => newPage());
    $('configure-ready').addEventListener('click', () => {
      $('ready-flow').scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('ready-file').focus({ preventScroll: true });
    });
    $('close-editor').addEventListener('click', closePanel);
    $('save-btn').addEventListener('click', saveTask);
    $('favorite-btn').addEventListener('click', toggleFavorite);
    $('delete-btn').addEventListener('click', () => {
      $('confirm-modal').classList.remove('hidden');
      $('cancel-delete').focus();
    });
    $('cancel-delete').addEventListener('click', () => {
      $('confirm-modal').classList.add('hidden');
      $('delete-btn').focus();
    });
    $('confirm-delete').addEventListener('click', removeTask);
    $('confirm-modal').addEventListener('click', e => {
      if (e.target === $('confirm-modal')) $('confirm-modal').classList.add('hidden');
    });

    // Guia de teste (modal)
    $('open-help').addEventListener('click', openHelpModal);
    $('close-help').addEventListener('click', closeHelpModal);
    $('close-help-footer').addEventListener('click', closeHelpModal);
    $('help-modal').addEventListener('click', e => {
      if (e.target === $('help-modal')) closeHelpModal();
    });

    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (!$('confirm-modal').classList.contains('hidden')) {
          $('confirm-modal').classList.add('hidden');
        } else if (!$('client-modal').classList.contains('hidden')) {
          closeClientModal();
        } else if (!$('help-modal').classList.contains('hidden')) {
          closeHelpModal();
        } else if (!$('editor-overlay').classList.contains('hidden')) {
          closePanel();
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!$('editor-overlay').classList.contains('hidden')) saveTask();
      }
    });

    ['title', 'content', 'kind', 'folder', 'item-status', 'post-date', 'remind-days'].forEach(id => {
      const eventName = ['kind', 'folder', 'item-status', 'post-date', 'remind-days'].includes(id)
        ? 'change'
        : 'input';
      $(id).addEventListener(eventName, () => {
        dirty = true;
        notice('Alterações não salvas');
      });
    });

    $('add-attachment').addEventListener('click', () => {
      const value = $('attachment-input').value.trim();
      try {
        const url = new URL(value);
        if (url.protocol !== 'https:') throw new Error('invalid');
      } catch {
        notice('Insira um link HTTPS válido para o arquivo ou imagem.', true);
        return;
      }
      $('content').value += ($('content').value.trim() ? '\n' : '') + value;
      $('attachment-input').value = '';
      dirty = true;
      renderAttachments();
      notice('Link adicionado. Clique em Salvar para registrar.');
    });

    $('content').addEventListener('input', renderAttachments);
    $('search').addEventListener('input', renderBoard);

    // Cadastro de templates de produção
    ['catalog-name', 'catalog-id', 'catalog-fields'].forEach(id =>
      $(id).addEventListener('input', () => {
        catalogError(id, '');
        $('catalog-feedback').textContent = '';
      })
    );

    $('catalog-url').addEventListener('input', () =>
      catalogError(
        'catalog-url',
        validCanvaUrl($('catalog-url').value.trim()) ? '' : 'Link não validado. Você ainda pode testar e salvar.'
      )
    );

    $('catalog-example').addEventListener('click', () => {
      $('catalog-client').value = getClients().includes('Dois Irmãos') ? 'Dois Irmãos' : getClients()[0];
      $('catalog-category').value = 'Encarte';
      $('catalog-name').value = 'Televendas';
      $('catalog-id').value = 'televendas';
      $('catalog-fields').value = 'produto, preco; validade\nchamada';
      $('catalog-cell-links').value = 'produto = B2\npreco = F2\nvalidade = G2\nchamada = H2';
      $('catalog-url').value = '';
      $('catalog-status').value = 'Ativo';
      ['catalog-name', 'catalog-id', 'catalog-fields'].forEach(id => catalogError(id, ''));
      catalogError('catalog-url', 'Link não informado. Você ainda pode testar e salvar.');
      $('catalog-feedback').textContent = 'Teste Televendas preenchido. Clique em Salvar template para verificar o cadastro.';
    });

    $('catalog-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (locks.catalog) return;
      if (!storage.isReady()) {
        $('catalog-feedback').textContent = 'Aguarde a leitura inicial dos registros.';
        return;
      }

      const name = $('catalog-name').value.trim();
      const templateId = $('catalog-id').value.trim();
      const url = $('catalog-url').value.trim();
      const identifiers = normalizedIds($('catalog-fields').value);

      let invalid = false;
      invalid = catalogError('catalog-name', !name ? 'Informe o nome do template.' : '') || invalid;
      invalid = catalogError('catalog-id', !templateId ? 'Informe o ID do template.' : '') || invalid;
      invalid = catalogError('catalog-fields', !identifiers ? 'Informe ao menos um identificador.' : '') || invalid;

      if (!$('catalog-client').value || !$('catalog-category').value) {
        $('catalog-feedback').textContent = 'Selecione cliente e categoria.';
        return;
      }

      catalogError(
        'catalog-url',
        !url
          ? 'Link não informado. Você ainda pode testar e salvar.'
          : !validCanvaUrl(url)
          ? 'Link não validado. Você ainda pode testar e salvar.'
          : ''
      );

      if (invalid) {
        $('catalog-feedback').textContent = 'Confira os campos obrigatórios destacados.';
        $('catalog-form').querySelector('[aria-invalid="true"]')?.focus();
        return;
      }

      const old = storage.findById($('catalog-edit-id').value);
      if (!old && storage.atCapacity()) {
        $('catalog-feedback').textContent = 'Limite de 999 itens atingido. Exclua um item para cadastrar outro.';
        return;
      }

      let cellLinks;
      try {
        cellLinks = parseCells($('catalog-cell-links').value, identifiers.split(', ').filter(Boolean));
      } catch (error) {
        $('catalog-feedback').textContent = error.message;
        return;
      }

      const now = new Date().toISOString();
      const row = {
        title: name,
        content: JSON.stringify(cellLinks),
        kind: 'ArtTemplate',
        folder: $('catalog-client').value,
        favorite: false,
        created_at: old?.created_at || now,
        updated_at: now,
        status: 'A fazer',
        template_category: $('catalog-category').value,
        template_id: templateId,
        template_url: url,
        template_fields: identifiers,
        template_status: $('catalog-status').value,
        template_name: '',
        kv_fields: '',
        attachment_url: '',
        job_status: '',
        art_url: '',
        job_error: ''
      };

      locks.catalog = true;
      $('catalog-save').disabled = true;
      $('catalog-save').textContent = 'Salvando...';
      $('catalog-feedback').textContent = 'Gravando template...';

      try {
        const result = old ? await storage.update({ ...old, ...row }) : await storage.create(row);
        if (!result.isOk) throw result.error || new Error('Falha ao gravar template.');

        renderProduction();
        $('catalog-form').reset();
        $('catalog-edit-id').value = '';
        $('catalog-cancel').classList.add('hidden');
        $('catalog-feedback').textContent = `Template salvo com sucesso${storage.isLocal() ? ' (modo local).' : '.'}`;
      } catch (error) {
        $('catalog-feedback').textContent = `Erro ao salvar template: ${storage.cause(error)}`;
      } finally {
        locks.catalog = false;
        $('catalog-save').disabled = false;
        $('catalog-save').textContent = 'Salvar template';
      }
    });

    $('catalog-list').addEventListener('click', async e => {
      const edit = e.target.closest('[data-edit-template]');
      const del = e.target.closest('[data-delete-template]');

      if (edit) {
        const r = storage.findById(edit.dataset.editTemplate);
        if (!r) return;
        $('catalog-edit-id').value = r.__backendId;
        $('catalog-client').value = r.folder;
        $('catalog-category').value = r.template_category;
        $('catalog-name').value = r.title;
        $('catalog-id').value = r.template_id;
        $('catalog-url').value = r.template_url;
        $('catalog-fields').value = r.template_fields || '';
        $('catalog-cell-links').value = Object.entries(savedCells(r))
          .map(([id, cell]) => `${id} = ${cell}`)
          .join('\n');
        $('catalog-status').value = r.template_status || 'Ativo';
        $('catalog-cancel').classList.remove('hidden');
        $('catalog-name').focus();
      }

      if (del) {
        const r = storage.findById(del.dataset.deleteTemplate);
        if (!r || locks.catalog) return;
        if (del.dataset.confirm !== 'yes') {
          del.dataset.confirm = 'yes';
          del.textContent = 'Confirmar exclusão';
          setTimeout(() => {
            if (del.isConnected && del.dataset.confirm === 'yes') {
              delete del.dataset.confirm;
              del.textContent = 'Excluir';
            }
          }, 4000);
          return;
        }
        locks.catalog = true;
        del.disabled = true;
        try {
          const result = await storage.remove(r);
          if (!result.isOk) throw result.error || new Error('Falha ao excluir.');
          renderProduction();
          $('catalog-feedback').textContent = 'Template excluído.';
        } catch (error) {
          $('catalog-feedback').textContent = `Erro ao excluir template: ${storage.cause(error)}`;
        } finally {
          locks.catalog = false;
          if (del.isConnected) del.disabled = false;
        }
      }
    });

    $('catalog-cancel').addEventListener('click', () => {
      $('catalog-form').reset();
      $('catalog-edit-id').value = '';
      $('catalog-cancel').classList.add('hidden');
    });

    $('kv-client').addEventListener('change', renderProduction);

    // Endpoint de integração
    $('integration-save').addEventListener('click', async () => {
      const value = $('integration-endpoint').value.trim();
      if (!secureEndpoint(value)) {
        $('integration-feedback').textContent = 'Informe um endpoint HTTPS válido.';
        return;
      }
      if (!storage.isReady() || locks.integration) return;

      const old = endpointRow();
      if (!old && storage.atCapacity()) {
        $('integration-feedback').textContent = 'Limite de itens atingido.';
        return;
      }

      locks.integration = true;
      $('integration-save').disabled = true;
      $('integration-feedback').textContent = 'Salvando...';
      const now = new Date().toISOString();

      try {
        const row = {
          title: 'Endpoint de integração',
          content: value,
          kind: 'IntegrationConfig',
          folder: 'Geral',
          favorite: false,
          created_at: old?.created_at || now,
          updated_at: now,
          status: 'A fazer'
        };
        const result = old ? await storage.update({ ...old, ...row }) : await storage.create(row);
        $('integration-feedback').textContent = result.isOk ? 'Endpoint salvo.' : 'Não foi possível salvar.';
      } catch {
        $('integration-feedback').textContent = 'Não foi possível salvar.';
      } finally {
        locks.integration = false;
        $('integration-save').disabled = false;
      }
    });

    // Planilha do fluxo KV
    $('sheet-file').addEventListener('change', async e => {
      const file = e.target.files[0];
      sheetData = null;
      sheetLinks = {};
      $('sheet-feedback').textContent = '';
      if (!file) {
        renderSheet();
        return;
      }

      try {
        sheetData = await parseSpreadsheetFile(file, $('sheet-header').checked);
        sheetLinks = { ...savedCells(storage.findById($('kv-template').value)) };
        renderSheet();
        $('sheet-feedback').textContent = 'Planilha carregada. Confira os endereços e valores antes de enviar.';
      } catch (err) {
        $('sheet-feedback').textContent = err.message || 'Não foi possível ler a planilha.';
        renderSheet();
      }
    });

    $('sheet-mapping').addEventListener('input', e => {
      if (!e.target.matches('[data-map]')) return;
      sheetLinks[e.target.dataset.map] = e.target.value.trim().toUpperCase();
      updateSheetPreview();
    });

    $('sheet-mapping').addEventListener('change', e => {
      if (!e.target.matches('[data-column]')) return;
      const id = e.target.dataset.column;
      const col = e.target.value;
      if (col === '') {
        sheetLinks[id] = '';
      } else {
        const selectedRow = $('sheet-row').value;
        const row =
          selectedRow !== ''
            ? Number(selectedRow)
            : CELL_PATTERN.test(sheetLinks[id] || '')
            ? window.XLSX.utils.decode_cell(sheetLinks[id]).r
            : sheetData.firstDataRow;
        sheetLinks[id] = window.XLSX.utils.encode_cell({
          r: Math.min(row, sheetData.matrix.length - 1),
          c: Number(col)
        });
      }
      const input = [...$('sheet-mapping').querySelectorAll('[data-map]')].find(x => x.dataset.map === id);
      if (input) input.value = sheetLinks[id];
      updateSheetPreview();
    });

    $('sheet-row').addEventListener('change', () => {
      if (!sheetData) return;
      const rowVal = $('sheet-row').value;
      if (rowVal !== '') {
        const targetRow = Number(rowVal);
        $('sheet-mapping')
          .querySelectorAll('[data-map]')
          .forEach(input => {
            const id = input.dataset.map;
            const currentCell = (sheetLinks[id] || '').trim().toUpperCase();
            if (CELL_PATTERN.test(currentCell)) {
              const col = window.XLSX.utils.decode_cell(currentCell).c;
              const nextCell = window.XLSX.utils.encode_cell({ r: targetRow, c: col });
              sheetLinks[id] = nextCell;
              input.value = nextCell;
            }
          });
      }
      updateSheetPreview();
    });

    $('sheet-header').addEventListener('change', () => {
      if ($('sheet-file').files.length) $('sheet-file').dispatchEvent(new Event('change'));
    });

    $('sheet-upload-action').addEventListener('click', () => $('sheet-file').click());

    $('kv-template').addEventListener('change', () => {
      sheetLinks = { ...savedCells(storage.findById($('kv-template').value)) };
      renderSheet();
    });

    // Submissão de demanda de arte (KV)
    $('kv-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (!storage.isReady() || locks.job) return;

      const template = records().find(r => r.__backendId === $('kv-template').value && r.kind === 'ArtTemplate');
      if (!template) {
        $('kv-feedback').textContent = 'Selecione um template ativo.';
        return;
      }
      if (storage.atCapacity()) {
        $('kv-feedback').textContent = 'Limite de itens atingido.';
        return;
      }
      if (sheetData) {
        const ids = sheetIdentifiers();
        if (!ids.length || ids.some(id => !validSheetCell(sheetLinks[id]))) {
          $('kv-feedback').textContent = 'Informe uma célula existente para cada elemento do template antes de enviar.';
          return;
        }
      }

      const file = $('kv-image').files[0];
      if (file && !secureEndpoint(endpoint())) {
        $('kv-feedback').textContent = 'Configure o endpoint HTTPS para enviar o arquivo.';
        return;
      }

      locks.job = true;
      $('kv-save').disabled = true;
      $('kv-feedback').textContent = 'Criando demanda...';

      try {
        let fileUrl = '';
        if (file) {
          const form = new FormData();
          form.append('file', file);
          const response = await fetch(`${endpoint().replace(/\/$/, '')}/uploads`, { method: 'POST', body: form });
          if (!response.ok) throw new Error('Falha no upload do arquivo.');
          const body = await response.json();
          if (!secureEndpoint(body.url || '')) throw new Error('O backend não retornou uma URL HTTPS para o arquivo.');
          fileUrl = body.url;
        }

        const now = new Date().toISOString();
        const fields = sheetData
          ? Object.fromEntries(sheetIdentifiers().map(id => [id, sheetValue(sheetLinks[id])]))
          : {
              produto: $('kv-product').value,
              preco: $('kv-price').value,
              validade: $('kv-validity').value,
              chamada: $('kv-call').value,
              observacoes: $('kv-notes').value
            };

        const row = {
          title: sheetData ? `${sheetData.name} · células vinculadas` : $('kv-product').value.trim(),
          content: sheetData
            ? `Planilha: ${sheetData.name}; células: ${JSON.stringify(sheetLinks)}`
            : $('kv-notes').value,
          kind: 'ArtJob',
          folder: $('kv-client').value,
          favorite: false,
          created_at: now,
          updated_at: now,
          status: 'A fazer',
          template_category: template.template_category,
          template_id: template.template_id,
          template_url: template.template_url,
          template_name: template.title,
          kv_fields: JSON.stringify(fields),
          attachment_url: fileUrl,
          job_status: 'Aguardando',
          art_url: '',
          job_error: ''
        };

        const result = await storage.create(row);
        if (!result.isOk) throw new Error('Não foi possível salvar a demanda.');

        if (!sheetData) $('kv-form').reset();
        renderProduction();

        const created = result.record || artJobs().find(r => r.created_at === now);
        if (created && secureEndpoint(endpoint())) {
          try {
            const state = await sendJob(created);
            $('kv-feedback').textContent = `Demanda enviada. Estado: ${state}`;
          } catch (error) {
            await storage.update({
              ...created,
              job_status: 'Erro',
              job_error: error.message || 'Falha de integração',
              updated_at: new Date().toISOString()
            });
            $('kv-feedback').textContent = `Demanda salva, mas o envio falhou: ${error.message || 'Falha de integração'}`;
          }
        } else {
          $('kv-feedback').textContent =
            'Demanda salva como Aguardando. Configure o endpoint e use “Enviar novamente” no histórico.';
        }
      } catch (error) {
        $('kv-feedback').textContent = error.message || 'Não foi possível criar a demanda.';
      } finally {
        locks.job = false;
        $('kv-save').disabled = false;
      }
    });

    // Histórico de artes (atualizar / reenviar)
    $('art-history').addEventListener('click', async e => {
      const refresh = e.target.closest('[data-refresh-job]');
      const retry = e.target.closest('[data-retry-job]');
      const targetBtn = refresh || retry;
      if (!targetBtn) return;

      const r = storage.findById(refresh?.dataset.refreshJob || retry?.dataset.retryJob);
      if (!r || locks.job) return;
      if (!secureEndpoint(endpoint())) {
        $('integration-feedback').textContent = 'Configure um endpoint HTTPS seguro.';
        return;
      }

      locks.job = true;
      targetBtn.disabled = true;

      try {
        if (retry) {
          const state = await sendJob(r);
          $('kv-feedback').textContent = `Estado atualizado: ${state}`;
        } else {
          const url = new URL(endpoint());
          url.pathname = `${url.pathname.replace(/\/$/, '')}/${encodeURIComponent(r.__backendId)}`;
          const response = await fetch(url.toString());
          if (!response.ok) throw new Error('Falha ao consultar o backend.');

          const body = await response.json();
          const state = JOB_STATES.includes(body.status) ? body.status : 'Erro';
          const output = body.file_url || body.output_url || body.editable_url || '';
          const validOutput = r.template_id === 'FLAT_FILE' ? secureEndpoint(output) : validCanvaUrl(output);

          if (state === 'Concluído' && !validOutput) {
            throw new Error('Resposta sem link HTTPS válido.');
          }

          const result = await storage.update({
            ...r,
            job_status: state,
            art_url: validOutput ? output : r.art_url || '',
            job_error: body.error || '',
            updated_at: new Date().toISOString()
          });
          if (!result.isOk) throw new Error('Falha ao salvar estado.');
          $('kv-feedback').textContent = `Estado atualizado: ${state}`;
        }
      } catch (error) {
        const result = await storage.update({
          ...r,
          job_status: 'Erro',
          job_error: error.message || 'Falha de integração',
          updated_at: new Date().toISOString()
        });
        $('kv-feedback').textContent = result.isOk
          ? `Erro: ${error.message || 'Falha de integração'}`
          : 'Falha na integração e ao salvar o erro.';
      } finally {
        locks.job = false;
        if (targetBtn.isConnected) targetBtn.disabled = false;
      }
    });

    // Fluxo de encarte pronto
    $('ready-fields').innerHTML = Object.entries(READY_FIELDS)
      .map(
        ([k, name]) =>
          `<label><input type="checkbox" data-ready-check="${k}"> ${name}</label>` +
          `<label for="ready-map-${k}">Coluna para ${name}<select id="ready-map-${k}" data-ready-map="${k}"></select></label>`
      )
      .join('');

    $('ready-fields').addEventListener('change', e => {
      if (e.target.dataset.readyMap) {
        readyMap[e.target.dataset.readyMap] = e.target.value;
        delete readyOverrides[e.target.dataset.readyMap];
      }
      if (e.target.dataset.readyCheck && !e.target.checked) {
        readyRegions = readyRegions.filter(r => r.field !== e.target.dataset.readyCheck);
        readyActiveRegionIndex = -1;
      }
      renderReady();
    });

    $('ready-review').addEventListener('change', e => {
      if (e.target.dataset.readyOverride) {
        readyOverrides[e.target.dataset.readyOverride] = e.target.value;
      }
    });

    $('ready-regions').addEventListener('change', e => {
      if (e.target.dataset.region === undefined) return;
      const r = readyRegions[Number(e.target.dataset.region)];
      if (r) {
        r[e.target.dataset.coord] = Math.max(0, Math.min(100, Number(e.target.value) || 0));
        renderReadyRegions();
      }
    });

    $('ready-regions').addEventListener('click', e => {
      const btn = e.target.closest('[data-remove-region]');
      if (btn) removeReadyRegion(Number(btn.dataset.removeRegion));
    });

    $('ready-sheet').addEventListener('change', loadReadySheet);
    $('ready-header').addEventListener('change', loadReadySheet);
    $('ready-upload-action').addEventListener('click', () => $('ready-sheet').click());
    $('ready-row').addEventListener('change', () => {
      readyOverrides = {};
      renderReady();
    });

    $('ready-prev-page').addEventListener('click', async () => {
      if (readyPdfDoc && readyCurrentPage > 1) {
        readyCurrentPage -= 1;
        await renderPdfPage(readyCurrentPage);
      }
    });

    $('ready-next-page').addEventListener('click', async () => {
      if (readyPdfDoc && readyCurrentPage < readyTotalPages) {
        readyCurrentPage += 1;
        await renderPdfPage(readyCurrentPage);
      }
    });

    $('ready-file').addEventListener('change', async e => {
      const file = e.target.files[0];
      const box = $('ready-preview');
      box.replaceChildren();
      readyRegions = [];
      readyActiveRegionIndex = -1;
      readyPdfDoc = null;
      readyCurrentPage = 1;
      readyTotalPages = 1;
      $('ready-page-bar').classList.add('hidden');

      if (readyObjectUrl) {
        URL.revokeObjectURL(readyObjectUrl);
        readyObjectUrl = '';
      }
      if (!file) return;

      try {
        if (!isAcceptedReadyFile(file)) {
          throw new Error('Escolha imagem (PNG, JPG, WebP) ou PDF de até 15 MB.');
        }

        const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
        if (isPdf) {
          if (!window.pdfjsLib) throw new Error('Visualizador de PDF indisponível.');
          window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

          const bytes = new Uint8Array(await file.arrayBuffer());
          try {
            readyPdfDoc = await window.pdfjsLib.getDocument({ data: bytes }).promise;
          } catch {
            readyPdfDoc = await window.pdfjsLib.getDocument({ data: bytes, disableWorker: true }).promise;
          }

          readyTotalPages = readyPdfDoc.numPages;
          readyCurrentPage = 1;
          $('ready-page-bar').classList.toggle('hidden', readyTotalPages <= 1);
          await renderPdfPage(1);
          readyMessage(
            readyTotalPages > 1
              ? `PDF carregado (${readyTotalPages} páginas). Navegue entre páginas para marcar áreas.`
              : 'PDF pronto para marcação.'
          );
        } else {
          readyObjectUrl = URL.createObjectURL(file);
          const img = document.createElement('img');
          img.src = readyObjectUrl;
          img.alt = 'Prévia do encarte enviado';
          box.append(img);
          readyMessage('Imagem pronta para marcação.');
          renderReadyRegions();
        }
      } catch (err) {
        e.target.value = '';
        readyMessage(err.message || 'Não foi possível abrir o arquivo.');
      }
    });

    const preview = $('ready-preview');
    preview.addEventListener('pointerdown', e => {
      if (e.target.closest('.region') || !preview.querySelector('img, canvas') || !$('ready-active').value) return;
      const rect = preview.getBoundingClientRect();
      readyDrawing = {
        x: Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100)),
        y: Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100))
      };
      const draftBox = document.createElement('div');
      draftBox.className = 'draft-region';
      preview.append(draftBox);
      preview.setPointerCapture(e.pointerId);
    });

    preview.addEventListener('pointermove', e => {
      if (!readyDrawing) return;
      const rect = preview.getBoundingClientRect();
      const x = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
      const draftBox = preview.querySelector('.draft-region');
      if (draftBox) {
        Object.assign(draftBox.style, {
          left: `${Math.min(x, readyDrawing.x)}%`,
          top: `${Math.min(y, readyDrawing.y)}%`,
          width: `${Math.abs(x - readyDrawing.x)}%`,
          height: `${Math.abs(y - readyDrawing.y)}%`
        });
      }
    });

    preview.addEventListener('pointerup', e => {
      if (!readyDrawing) return;
      const rect = preview.getBoundingClientRect();
      const x = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
      if (Math.abs(x - readyDrawing.x) > 1 && Math.abs(y - readyDrawing.y) > 1) {
        readyRegions.push({
          field: $('ready-active').value,
          x: +Math.min(x, readyDrawing.x).toFixed(1),
          y: +Math.min(y, readyDrawing.y).toFixed(1),
          w: +Math.abs(x - readyDrawing.x).toFixed(1),
          h: +Math.abs(y - readyDrawing.y).toFixed(1),
          page: readyCurrentPage
        });
        readyActiveRegionIndex = readyRegions.length - 1;
      }
      readyDrawing = null;
      preview.querySelector('.draft-region')?.remove();
      renderReadyRegions();
    });

    $('ready-generate').addEventListener('click', async () => {
      if (!storage.isReady() || locks.ready) return;

      const file = $('ready-file').files[0];
      const selected = readySelected();
      if (!file || !readyData || !selected.length) {
        readyMessage('Envie encarte e planilha e marque ao menos uma informação.');
        return;
      }
      if (selected.some(k => !readyMap[k] || !readyValue(k).trim() || !readyRegions.some(r => r.field === k))) {
        readyMessage('Cada informação marcada precisa de coluna, valor e área na prévia.');
        return;
      }
      if (!secureEndpoint(endpoint())) {
        readyMessage('Configure o endpoint HTTPS na seção Integração segura.');
        return;
      }
      if (storage.atCapacity()) {
        readyMessage('Limite de 999 itens atingido.');
        return;
      }

      locks.ready = true;
      $('ready-generate').disabled = true;
      readyMessage('Enviando encarte...');

      try {
        const form = new FormData();
        form.append('file', file);
        const upload = await fetch(`${endpoint().replace(/\/$/, '')}/uploads`, { method: 'POST', body: form });
        if (!upload.ok) throw new Error(`O upload falhou (HTTP ${upload.status}).`);
        const uploaded = await upload.json();
        if (!secureEndpoint(uploaded.url || '')) {
          throw new Error('O servidor não retornou URL HTTPS do arquivo.');
        }

        const now = new Date().toISOString();
        const row = {
          title: `${file.name} · linha ${Number($('ready-row').value) + 1}`,
          content: `Encarte pronto: ${file.name}; planilha: ${readyData.name}; vínculos: ${JSON.stringify(readyMap)}`,
          kind: 'ArtJob',
          folder: $('ready-client').value,
          favorite: false,
          created_at: now,
          updated_at: now,
          status: 'A fazer',
          template_category: 'Encarte',
          template_id: 'FLAT_FILE',
          template_name: 'Arquivo pronto (imagem/PDF)',
          template_url: '',
          kv_fields: JSON.stringify({
            values: Object.fromEntries(selected.map(k => [k, readyValue(k)])),
            mapping: Object.fromEntries(selected.map(k => [k, readyMap[k]])),
            regions: readyRegions,
            source_name: file.name,
            page: readyCurrentPage
          }),
          attachment_url: uploaded.url,
          job_status: 'Aguardando',
          art_url: '',
          job_error: ''
        };

        const saved = await storage.create(row);
        if (!saved.isOk) throw new Error('Não foi possível registrar a demanda.');
        readyMessage('Upload persistido. Aguardando processamento...');

        const created = saved.record || artJobs().find(r => r.created_at === now);
        if (created) {
          try {
            const state = await sendJob(created);
            readyMessage(`Processamento: ${state}. Atualize o status no histórico.`);
          } catch (err) {
            const update = await storage.update({
              ...created,
              job_status: 'Erro',
              job_error: err.message || 'Falha no processamento',
              updated_at: new Date().toISOString()
            });
            readyMessage(
              update.isOk
                ? `Encarte salvo, mas processamento falhou: ${err.message}`
                : 'Encarte salvo, mas não foi possível atualizar o erro.'
            );
          }
        } else {
          readyMessage('Encarte salvo. Use “Enviar novamente” no histórico para iniciar o processamento.');
        }

        $('ready-result').textContent = 'Acompanhe o status e abra a versão editada no Histórico das artes.';
      } catch (err) {
        readyMessage(err.message || 'Falha ao gerar encarte.');
      } finally {
        locks.ready = false;
        $('ready-generate').disabled = false;
      }
    });
  }

  /* ==========================
     Inicialização
     ========================== */
  function syncOpenEditorWithStorage() {
    if (selectedId && !draft && !storage.findById(selectedId)) {
      selectedId = null;
      dirty = false;
      $('confirm-modal').classList.add('hidden');
      $('editor-overlay').classList.add('hidden');
      document.body.style.overflow = '';
    } else if (selectedId && !draft && !dirty && currentTask()) {
      const r = currentTask();
      $('title').value = r.title || '';
      $('content').value = r.content || '';
      renderAttachments();
      $('kind').value = ['Documento', ...CATEGORIES].includes(r.kind) ? r.kind : 'Nota';
      $('folder').value = groupOf(r);
      $('item-status').value = stageOf(r);
      $('post-date').value = r.post_date || '';
      $('remind-days').value = String(r.remind_days ?? 7);
      $('updated-label').textContent = formatDate(r.updated_at);
      $('favorite-btn').classList.toggle('favorite-on', Boolean(r.favorite));
      $('favorite-btn').querySelector('span').textContent = r.favorite ? 'Favorito' : 'Favoritar';
    }
  }

  async function init() {
    bindEvents();
    bindBoardDragAndDrop();
    refreshIcons();
    resetScheduleForm();
    renderAll();

    const status = await storage.init(() => {
      syncOpenEditorWithStorage();
      renderAll();
    });

    $('catalog-mode').textContent = status.message;
    if (status.isLocal) {
      boardNotice(status.message);
    }
    renderAll();
  }

  init();
})();
