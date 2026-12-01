(function (global) {
  'use strict';

  const LOCAL_RECORDS_KEY = 'ares-note-records-v1';
  const LEGACY_TEMPLATES_KEY = 'ares-note-art-templates-v1';
  const MAX_SDK_RECORDS = 999;

  let records = [];
  let localMode = false;
  let ready = false;
  let dataListener = null;
  let pendingMoveId = null;

  function cause(error) {
    if (!error) return 'Erro desconhecido';
    if (typeof error === 'string') return error;
    return error.message || error.error?.message || JSON.stringify(error) || 'Erro desconhecido';
  }

  function makeLocalId(prefix = 'local') {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function readJsonArray(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      throw new Error(`Falha ao ler armazenamento local (${key}): ${cause(error)}`);
    }
  }

  function readLocalRecords() {
    const unified = readJsonArray(LOCAL_RECORDS_KEY).filter(
      r => r && typeof r === 'object' && typeof r.__backendId === 'string'
    );
    const legacy = readJsonArray(LEGACY_TEMPLATES_KEY).filter(
      r => r && r.kind === 'ArtTemplate' && typeof r.__backendId === 'string'
    );

    if (!legacy.length) return unified;

    const existingIds = new Set(unified.map(r => r.__backendId));
    const merged = [...unified];
    for (const item of legacy) {
      if (!existingIds.has(item.__backendId)) {
        merged.push(item);
      }
    }
    return merged;
  }

  function writeLocalRecords(list) {
    try {
      localStorage.setItem(LOCAL_RECORDS_KEY, JSON.stringify(list));
    } catch (error) {
      throw new Error(`Falha ao gravar no armazenamento local: ${cause(error)}`);
    }
  }

  function notify() {
    if (typeof dataListener === 'function') {
      dataListener(records);
    }
  }

  function isLocalRecord(recordOrId) {
    const id = typeof recordOrId === 'string' ? recordOrId : recordOrId?.__backendId;
    return typeof id === 'string' && (id.startsWith('local-') || id.startsWith('local-template-'));
  }

  function mergeLegacyTemplatesInto(sdkRecords) {
    try {
      const legacy = readJsonArray(LEGACY_TEMPLATES_KEY).filter(
        r => r && r.kind === 'ArtTemplate' && typeof r.__backendId === 'string'
      );
      if (!legacy.length) return sdkRecords;
      const filtered = sdkRecords.filter(r => !String(r.__backendId).startsWith('local-template-'));
      return [...filtered, ...legacy];
    } catch {
      return sdkRecords;
    }
  }

  async function init(onChange) {
    dataListener = onChange;
    const sdk = global.dataSdk;

    if (!sdk || typeof sdk.init !== 'function') {
      localMode = true;
      records = readLocalRecords();
      ready = true;
      notify();
      return {
        isLocal: true,
        message: 'Modo local ativo neste navegador (armazenamento via localStorage).'
      };
    }

    try {
      const result = await sdk.init({
        onDataChanged(data) {
          if (!Array.isArray(data)) {
            throw new Error('A planilha retornou registros em formato inválido.');
          }
          if (pendingMoveId) {
            const pending = records.find(r => r.__backendId === pendingMoveId);
            records = data.map(r =>
              r.__backendId === pendingMoveId && pending
                ? { ...r, status: pending.status, updated_at: pending.updated_at }
                : r
            );
          } else {
            records = data;
          }
          records = mergeLegacyTemplatesInto(records);
          notify();
        }
      });

      if (!result?.isOk) {
        throw new Error(`A planilha do Canva não iniciou: ${cause(result?.error)}`);
      }

      localMode = false;
      ready = true;
      notify();
      return {
        isLocal: false,
        message: 'Registros sincronizados com a planilha do Canva.'
      };
    } catch (error) {
      localMode = true;
      records = readLocalRecords();
      ready = true;
      notify();
      return {
        isLocal: true,
        message: `Integração indisponível (${cause(error)}). Modo local ativo neste navegador; registros locais não sincronizam com a planilha do Canva.`
      };
    }
  }

  function getRecords() {
    return records;
  }

  function findById(id) {
    return records.find(r => r.__backendId === id);
  }

  function isReady() {
    return ready;
  }

  function isLocal() {
    return localMode;
  }

  function setPendingMove(id) {
    pendingMoveId = id;
  }

  function atCapacity() {
    return !localMode && records.length >= MAX_SDK_RECORDS;
  }

  async function create(row) {
    if (!ready) {
      return { isOk: false, error: new Error('Armazenamento ainda não inicializado.') };
    }
    if (atCapacity()) {
      return { isOk: false, error: new Error(`Limite de ${MAX_SDK_RECORDS} itens atingido.`) };
    }

    if (localMode) {
      try {
        const created = { ...row, __backendId: makeLocalId('local') };
        const next = [...readLocalRecords(), created];
        writeLocalRecords(next);
        records = next;
        notify();
        return { isOk: true, record: created };
      } catch (error) {
        return { isOk: false, error };
      }
    }

    try {
      const sdk = global.dataSdk;
      const result = await sdk.create(row);
      if (!result?.isOk) {
        return { isOk: false, error: result?.error || new Error('Falha ao criar registro no SDK.') };
      }

      // Garante que o registro exista imediatamente em memória mesmo se o callback
      // onDataChanged chegar de forma assíncrona após o resolve de create().
      let created =
        result.data ||
        result.record ||
        records.find(r => r.kind === row.kind && r.created_at === row.created_at);

      if (!created) {
        created = { ...row, __backendId: `pending-${row.created_at}-${Math.random().toString(36).slice(2, 6)}` };
        records = [...records, created];
        notify();
      }

      return { isOk: true, record: created };
    } catch (error) {
      return { isOk: false, error };
    }
  }

  async function update(row) {
    if (!ready) {
      return { isOk: false, error: new Error('Armazenamento ainda não inicializado.') };
    }

    if (localMode || isLocalRecord(row)) {
      try {
        const currentList = localMode ? readLocalRecords() : readJsonArray(LEGACY_TEMPLATES_KEY);
        const index = currentList.findIndex(r => r.__backendId === row.__backendId);
        if (index >= 0) {
          currentList[index] = { ...currentList[index], ...row };
        } else {
          currentList.push(row);
        }

        if (localMode) {
          writeLocalRecords(currentList);
          records = currentList;
        } else {
          localStorage.setItem(LEGACY_TEMPLATES_KEY, JSON.stringify(currentList));
          records = mergeLegacyTemplatesInto(records);
        }
        notify();
        return { isOk: true, record: row };
      } catch (error) {
        return { isOk: false, error };
      }
    }

    try {
      const sdk = global.dataSdk;
      const result = await sdk.update(row);
      if (!result?.isOk) {
        return { isOk: false, error: result?.error || new Error('Falha ao atualizar registro no SDK.') };
      }
      records = records.map(r => (r.__backendId === row.__backendId ? { ...r, ...row } : r));
      notify();
      return { isOk: true, record: row };
    } catch (error) {
      return { isOk: false, error };
    }
  }

  async function remove(row) {
    if (!ready) {
      return { isOk: false, error: new Error('Armazenamento ainda não inicializado.') };
    }

    if (localMode || isLocalRecord(row)) {
      try {
        if (localMode) {
          const next = readLocalRecords().filter(r => r.__backendId !== row.__backendId);
          writeLocalRecords(next);
          records = next;
        } else {
          const nextLegacy = readJsonArray(LEGACY_TEMPLATES_KEY).filter(
            r => r.__backendId !== row.__backendId
          );
          localStorage.setItem(LEGACY_TEMPLATES_KEY, JSON.stringify(nextLegacy));
          records = records.filter(r => r.__backendId !== row.__backendId);
        }
        notify();
        return { isOk: true };
      } catch (error) {
        return { isOk: false, error };
      }
    }

    try {
      const sdk = global.dataSdk;
      const result = await sdk.delete(row);
      if (!result?.isOk) {
        return { isOk: false, error: result?.error || new Error('Falha ao excluir registro no SDK.') };
      }
      records = records.filter(r => r.__backendId !== row.__backendId);
      notify();
      return { isOk: true };
    } catch (error) {
      return { isOk: false, error };
    }
  }

  global.AresStorage = {
    init,
    getRecords,
    findById,
    isReady,
    isLocal,
    atCapacity,
    setPendingMove,
    create,
    update,
    remove,
    cause
  };
})(window);
