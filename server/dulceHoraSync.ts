import { randomUUID } from "node:crypto";
import { db, queryOne } from "./db.js";
import { datesNeedingBaseRefresh, recentDetailWindow } from "./recentProductBackfill.js";
import {
  DulceHoraAuthenticationError,
  DulceHoraClient,
  DulceHoraRateLimitError,
  getDulceHoraCredentials,
  hasParseableDetail,
  type DulceHoraCredentials,
  type DulceHoraDocument,
  type DulceHoraStatisticsPayload,
  type DulceHoraWastePayload,
  type RegistryEntry,
  type ProductCatalogItem
} from "./dulceHoraClient.js";

type SyncInput = {
  branchId: string;
  organizationId: string;
  userId: string;
  date: string;
  includeWaste?: boolean;
  includeStatistics?: boolean;
};

type DetailHydrationInput = SyncInput & {
  limit?: number;
};

type DetailBacklogInput = Omit<SyncInput, "date"> & {
  dateFrom: string;
  dateTo: string;
  limit?: number;
  maxDurationMs?: number;
  integration?: string;
};

export type RecentProductBackfillInput = Omit<SyncInput, "date" | "includeWaste" | "includeStatistics"> & {
  dateTo: string;
  days?: number;
  refreshLastDate?: boolean;
  detailLimit?: number;
  maxDetailDurationMs?: number;
};

type ParsedItem = {
  externalProductId: string;
  source: "product" | "custom";
  originalName: string;
  category?: string;
  quantity: number;
  unitPrice: number | null;
  discount: number;
  lineTotal: number;
  raw: unknown;
};

type ParsedDocument = {
  externalId: string;
  documentNumber: string | null;
  documentType: string;
  saleDate: string;
  saleTime: string | null;
  subtotal: number | null;
  discount: number;
  total: number;
  paymentMethod: string | null;
  status: string;
  rawData: Record<string, unknown>;
  items: ParsedItem[];
};

type ParsedWasteRecord = {
  externalId: string;
  externalEventId: string;
  date: string;
  productExternalId: string;
  productName: string;
  category?: string;
  quantity: number;
  unitCost: number | null;
  totalCost: number;
  userName: string | null;
  rawData: Record<string, unknown>;
};

type LoadedDateData = {
  catalog: Map<string, ProductCatalogItem>;
  wastePayload: DulceHoraWastePayload;
  statisticsEntries: Array<Record<string, unknown>>;
  registryEntries: RegistryEntry[];
  registryDocuments: DulceHoraDocument[];
  registryFallbackEntries: RegistryEntry[];
  registryErrors: string[];
  warnings: string[];
};

export type SyncResult = {
  runId: string;
  date: string;
  recordsReceived: number;
  recordsCreated: number;
  recordsUpdated: number;
  recordsRejected: number;
  itemRows: number;
  wasteRecordsReceived: number;
  wasteRecordsCreated: number;
  wasteRecordsUpdated: number;
  errors: string[];
  warnings: string[];
  detailRecordsRemaining?: number;
};

export type SyncHistoryResult = SyncResult & {
  dateFrom: string | null;
  dateTo: string | null;
  datesSynced: number;
};

export type SyncHistoryProgress = {
  date: string;
  recordsReceived: number;
  itemRows: number;
  wasteRecordsReceived: number;
  datesSynced: number;
};

export async function syncDulceHoraDate(input: SyncInput): Promise<SyncResult> {
  const credentials = getDulceHoraCredentials();
  if (!credentials) {
    throw new Error("Faltan DULCE_HORA_USERNAME y DULCE_HORA_PASSWORD en el entorno del backend");
  }

  const runId = randomUUID();
  await db.query(
    `insert into sync_runs (id, branch_id, integration, status)
     values ($1, $2, 'dulce-hora-panel', 'running')`,
    [runId, input.branchId]
  );

  const result: SyncResult = {
    runId,
    date: input.date,
    recordsReceived: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
    itemRows: 0,
    wasteRecordsReceived: 0,
    wasteRecordsCreated: 0,
    wasteRecordsUpdated: 0,
    errors: [],
    warnings: []
  };

  try {
    const loaded = await loadDateData(credentials, input.date, {
      includeWaste: input.includeWaste ?? true,
      includeStatistics: input.includeStatistics,
      branchId: input.branchId
    });
    result.warnings.push(...loaded.warnings);
    const statisticsEntries = loaded.statisticsEntries;

    if (statisticsEntries.length > 0) {
      result.recordsReceived = Math.max(statisticsEntries.length, loaded.registryEntries.length);

      for (const detail of statisticsEntries) {
        try {
          const parsed = parseDocument(statisticsDocument(detail), input.date, loaded.catalog);
          const upsert = await saveDocument(input.organizationId, input.branchId, parsed);
          result.recordsCreated += upsert.created ? 1 : 0;
          result.recordsUpdated += upsert.created ? 0 : 1;
          result.itemRows += parsed.items.length;
        } catch (error) {
          result.recordsRejected += 1;
          result.errors.push(error instanceof Error ? error.message : "Error desconocido");
        }
      }

      await saveLoadedRegistryDocuments(input, result, loaded);
    } else {
      result.recordsReceived = loaded.registryEntries.length;
      await saveLoadedRegistryDocuments(input, result, loaded);
    }

    const wasteResult = await saveWasteRecords(
      input.organizationId,
      input.branchId,
      input.date,
      loaded.wastePayload
    );
    result.wasteRecordsReceived = wasteResult.received;
    result.wasteRecordsCreated = wasteResult.created;
    result.wasteRecordsUpdated = wasteResult.updated;

    await finishRun(runId, "success", result);
    await auditSync(input.organizationId, input.userId, runId, result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Error desconocido";
    result.errors.push(message);
    await finishRun(runId, "failed", result, message);
    throw error;
  }
}

export async function hydrateDulceHoraDateDetails(input: DetailHydrationInput): Promise<SyncResult> {
  const credentials = getDulceHoraCredentials();
  if (!credentials) {
    throw new Error("Faltan DULCE_HORA_USERNAME y DULCE_HORA_PASSWORD en el entorno del backend");
  }

  const runId = randomUUID();
  await db.query(
    `insert into sync_runs (id, branch_id, integration, status)
     values ($1, $2, 'dulce-hora-panel-details', 'running')`,
    [runId, input.branchId]
  );

  const result: SyncResult = {
    runId,
    date: input.date,
    recordsReceived: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
    itemRows: 0,
    wasteRecordsReceived: 0,
    wasteRecordsCreated: 0,
    wasteRecordsUpdated: 0,
    errors: [],
    warnings: []
  };

  try {
    await withDulceHoraSession(credentials, async (client) => {
      const limit = readDetailHydrationLimit(input.limit);
      let { entries: candidates, totalMissing } = await entriesNeedingDetailFromDatabase(input.branchId, input.date);
      if (candidates.length === 0 && totalMissing === 0) {
        const registryEntries = await client.fetchRegistry(input.date);
        result.recordsReceived = registryEntries.length;
        candidates = await entriesNeedingDetail(input.branchId, registryEntries);
        totalMissing = candidates.length;
      } else {
        result.recordsReceived = totalMissing;
      }
      const selectedEntries = candidates.slice(0, limit);
      const catalog = await catalogFromDatabase(input.organizationId);
      let completedDetailRecords = 0;

      for (const entry of selectedEntries) {
        try {
          const document = await fetchDocumentWithRetry(client, entry);
          const parsed = parseDocument(document, input.date, catalog);
          const upsert = await saveDocument(input.organizationId, input.branchId, parsed);
          result.recordsCreated += upsert.created ? 1 : 0;
          result.recordsUpdated += upsert.created ? 0 : 1;
          result.itemRows += parsed.items.length;
          completedDetailRecords += 1;
        } catch (error) {
          if (error instanceof DulceHoraAuthenticationError) throw error;
          if (error instanceof DulceHoraRateLimitError) {
            result.warnings.push("Dulce Hora limito temporalmente la lectura de detalles; se continua en la proxima pasada.");
            break;
          }
          result.recordsRejected += 1;
          result.errors.push(error instanceof Error ? error.message : "Error desconocido");
        }
      }

      const remaining = Math.max(0, totalMissing - completedDetailRecords);
      result.detailRecordsRemaining = remaining;
      if (remaining > 0) {
        result.warnings.push(`Quedan ${remaining} comprobantes sin detalle de productos; se completan en proximas sincronizaciones.`);
      }
    });

    await finishRun(runId, "success", result);
    await auditSync(input.organizationId, input.userId, runId, result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Error desconocido";
    result.errors.push(message);
    await finishRun(runId, "failed", result, message);
    throw error;
  }
}

export async function hydrateDulceHoraDetailBacklog(input: DetailBacklogInput): Promise<SyncResult> {
  const credentials = getDulceHoraCredentials();
  if (!credentials) {
    throw new Error("Faltan DULCE_HORA_USERNAME y DULCE_HORA_PASSWORD en el entorno del backend");
  }

  const runId = randomUUID();
  const integration = input.integration ?? "dulce-hora-panel-details-backlog";
  await db.query(
    `insert into sync_runs (id, branch_id, integration, status)
     values ($1, $2, $3, 'running')`,
    [runId, input.branchId, integration]
  );

  const result: SyncResult = {
    runId,
    date: input.dateTo,
    recordsReceived: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
    itemRows: 0,
    wasteRecordsReceived: 0,
    wasteRecordsCreated: 0,
    wasteRecordsUpdated: 0,
    errors: [],
    warnings: []
  };

  try {
    const startedAt = Date.now();
    const limit = readDetailHydrationLimit(input.limit);
    const { entries, totalMissing } = await entriesNeedingDetailBacklogFromDatabase(
      input.branchId,
      input.dateFrom,
      input.dateTo,
      limit
    );
    result.recordsReceived = totalMissing;

    if (entries.length > 0) {
      await withDulceHoraSession(credentials, async (client) => {
        const databaseCatalog = await catalogFromDatabase(input.organizationId);
        const knownProducts = new Map(
          [...databaseCatalog.entries()]
            .filter(([, product]) => product.productId)
            .map(([key, product]) => [key, { id: product.productId!, name: product.name }] as const)
        );
        let statistics: DulceHoraStatisticsPayload | null = null;
        try {
          statistics = await client.fetchStatistics();
        } catch (error) {
          result.warnings.push("No se pudo leer el detalle agrupado; se usara el comprobante individual como respaldo.");
          console.warn("[dulce-hora:bulk-details]", error instanceof Error ? error.message : error);
        }
        const catalog = new Map([...databaseCatalog, ...(statistics?.catalog ?? new Map())]);
        const bulkDetails = new Map<string, Record<string, unknown>>();
        for (const detail of statistics?.documents ?? []) {
          if (!hasParseableDetail(detail.detalle)) continue;
          const date = documentDate(detail);
          if (date >= input.dateFrom && date <= input.dateTo) {
            bulkDetails.set(`${date}|${statisticsEntryKey(detail)}`, detail);
          }
        }
        let completedDetailRecords = 0;
        const bulkCandidates = entries.filter((candidate) =>
          bulkDetails.has(`${candidate.date}|${registryEntryKey(candidate.entry)}`)
        );
        const fallbackCandidates = entries.filter((candidate) =>
          !bulkDetails.has(`${candidate.date}|${registryEntryKey(candidate.entry)}`)
        );

        for (const candidate of [...bulkCandidates, ...fallbackCandidates]) {
          if (input.maxDurationMs && Date.now() - startedAt >= input.maxDurationMs) {
            result.warnings.push("La recuperacion de productos alcanzo su limite seguro; los pendientes siguen en la proxima pasada.");
            break;
          }
          try {
            const bulkDetail = bulkDetails.get(`${candidate.date}|${registryEntryKey(candidate.entry)}`);
            const document = bulkDetail ? statisticsDocument(bulkDetail) : await fetchDocumentWithRetry(client, candidate.entry);
            if (!hasParseableDetail(document.detail.detalle)) {
              throw new Error(`El comprobante ${registryEntryKey(candidate.entry)} no contiene un detalle valido`);
            }
            const parsed = parseDocument(document, candidate.date, catalog);
            parsed.rawData = { ...parsed.rawData, _detailVerified: true };
            const upsert = await saveDocument(input.organizationId, input.branchId, parsed, knownProducts);
            result.recordsCreated += upsert.created ? 1 : 0;
            result.recordsUpdated += upsert.created ? 0 : 1;
            result.itemRows += parsed.items.length;
            completedDetailRecords += 1;
          } catch (error) {
            if (error instanceof DulceHoraAuthenticationError) throw error;
            if (error instanceof DulceHoraRateLimitError) {
              result.warnings.push("Dulce Hora limito temporalmente la lectura de detalles; se continua en la proxima pasada.");
              break;
            }
            result.recordsRejected += 1;
            result.errors.push(error instanceof Error ? error.message : "Error desconocido");
          }
        }

        result.detailRecordsRemaining = Math.max(0, totalMissing - completedDetailRecords);
      });
    } else {
      result.detailRecordsRemaining = totalMissing;
    }

    if ((result.detailRecordsRemaining ?? 0) > 0) {
      result.warnings.push(
        `Quedan ${result.detailRecordsRemaining} comprobantes sin detalle de productos; se completan automaticamente en proximas pasadas.`
      );
    }

    await finishRun(runId, "success", result);
    await auditSync(input.organizationId, input.userId, runId, result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Error desconocido";
    result.errors.push(message);
    await finishRun(runId, "failed", result, message);
    throw error;
  }
}

export async function syncRecentProductBackfill(input: RecentProductBackfillInput) {
  const window = recentDetailWindow(input.dateTo, input.days ?? 4);
  const completedBaseSyncs = await successfulBaseSyncDates(input.branchId, window.dateFrom, window.dateTo);
  const datesToRefresh = datesNeedingBaseRefresh(window, completedBaseSyncs, input.refreshLastDate ?? true);
  const baseResults: SyncResult[] = [];

  for (const date of datesToRefresh) {
    baseResults.push(
      await syncDulceHoraDate({
        branchId: input.branchId,
        organizationId: input.organizationId,
        userId: input.userId,
        date,
        includeWaste: false,
        includeStatistics: false
      })
    );
  }

  const details = await hydrateDulceHoraDetailBacklog({
    branchId: input.branchId,
    organizationId: input.organizationId,
    userId: input.userId,
    dateFrom: window.dateFrom,
    dateTo: window.dateTo,
    limit: input.detailLimit,
    maxDurationMs: input.maxDetailDurationMs,
    integration: "dulce-hora-panel-details-background"
  });

  return { window, datesToRefresh, baseResults, details };
}

export async function syncDulceHoraHistory(
  input: Omit<SyncInput, "date"> & {
    dateFrom?: string | null;
    dateTo?: string | null;
    includeWaste?: boolean;
    onDateSynced?: (progress: SyncHistoryProgress) => void | Promise<void>;
  }
): Promise<SyncHistoryResult> {
  const credentials = getDulceHoraCredentials();
  if (!credentials) {
    throw new Error("Faltan DULCE_HORA_USERNAME y DULCE_HORA_PASSWORD en el entorno del backend");
  }

  const runId = randomUUID();
  await db.query(
    `insert into sync_runs (id, branch_id, integration, status)
     values ($1, $2, 'dulce-hora-panel-history', 'running')`,
    [runId, input.branchId]
  );

  const result: SyncHistoryResult = {
    runId,
    date: "historial",
    dateFrom: null,
    dateTo: null,
    datesSynced: 0,
    recordsReceived: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
    itemRows: 0,
    wasteRecordsReceived: 0,
    wasteRecordsCreated: 0,
    wasteRecordsUpdated: 0,
    errors: [],
    warnings: []
  };

  try {
    const includeWaste = input.includeWaste ?? true;
    const { statistics, wastePayload, catalog } = await withDulceHoraSession(credentials, async (client) => {
      const statistics = await client.fetchStatistics();
      const wastePayload = includeWaste ? await client.fetchWasteRecords() : emptyWastePayload();
      const catalog = statistics.catalog.size > 0 ? statistics.catalog : await client.fetchCatalog();
      return { statistics, wastePayload, catalog };
    });
    const documentsByDate = groupByDate(statistics.documents);
    const dates = [...new Set([...documentsByDate.keys(), ...(includeWaste ? wasteDates(wastePayload) : [])])]
      .filter((date) => (!input.dateFrom || date >= input.dateFrom) && (!input.dateTo || date <= input.dateTo))
      .sort();
    result.dateFrom = dates[0] ?? null;
    result.dateTo = dates.at(-1) ?? null;

    for (const date of dates) {
      const entries = documentsByDate.get(date) ?? [];
      result.recordsReceived += entries.length;

      for (const detail of entries) {
        try {
          const parsed = parseDocument(statisticsDocument(detail), date, catalog);
          const upsert = await saveDocument(input.organizationId, input.branchId, parsed);
          result.recordsCreated += upsert.created ? 1 : 0;
          result.recordsUpdated += upsert.created ? 0 : 1;
          result.itemRows += parsed.items.length;
        } catch (error) {
          result.recordsRejected += 1;
          result.errors.push(error instanceof Error ? error.message : "Error desconocido");
        }
      }

      const wasteResult = includeWaste
        ? await saveWasteRecords(
            input.organizationId,
            input.branchId,
            date,
            wastePayload
          )
        : { received: 0, created: 0, updated: 0 };
      result.wasteRecordsReceived += wasteResult.received;
      result.wasteRecordsCreated += wasteResult.created;
      result.wasteRecordsUpdated += wasteResult.updated;
      if (entries.length > 0 || wasteResult.received > 0) result.datesSynced += 1;
      await input.onDateSynced?.({
        date,
        recordsReceived: entries.length,
        itemRows: result.itemRows,
        wasteRecordsReceived: result.wasteRecordsReceived,
        datesSynced: result.datesSynced
      });
    }

    await finishRun(runId, "success", result);
    await auditSync(input.organizationId, input.userId, runId, result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Error desconocido";
    result.errors.push(message);
    await finishRun(runId, "failed", result, message);
    throw error;
  }
}

export async function syncDulceHoraWasteHistory(
  input: Omit<SyncInput, "date"> & { dateFrom?: string | null; dateTo?: string | null }
): Promise<SyncHistoryResult> {
  const credentials = getDulceHoraCredentials();
  if (!credentials) {
    throw new Error("Faltan DULCE_HORA_USERNAME y DULCE_HORA_PASSWORD en el entorno del backend");
  }

  const runId = randomUUID();
  await db.query(
    `insert into sync_runs (id, branch_id, integration, status)
     values ($1, $2, 'dulce-hora-waste-history', 'running')`,
    [runId, input.branchId]
  );

  const result: SyncHistoryResult = {
    runId,
    date: "historial",
    dateFrom: null,
    dateTo: null,
    datesSynced: 0,
    recordsReceived: 0,
    recordsCreated: 0,
    recordsUpdated: 0,
    recordsRejected: 0,
    itemRows: 0,
    wasteRecordsReceived: 0,
    wasteRecordsCreated: 0,
    wasteRecordsUpdated: 0,
    errors: [],
    warnings: []
  };

  try {
    const wastePayload = await withDulceHoraSession(credentials, (client) => client.fetchWasteRecords());
    const dates = [...new Set(wasteDates(wastePayload))]
      .filter((date) => (!input.dateFrom || date >= input.dateFrom) && (!input.dateTo || date <= input.dateTo))
      .sort();
    result.dateFrom = dates[0] ?? input.dateFrom ?? null;
    result.dateTo = dates.at(-1) ?? input.dateTo ?? null;

    for (const date of dates) {
      const wasteResult = await saveWasteRecords(
        input.organizationId,
        input.branchId,
        date,
        wastePayload
      );
      result.wasteRecordsReceived += wasteResult.received;
      result.wasteRecordsCreated += wasteResult.created;
      result.wasteRecordsUpdated += wasteResult.updated;
      if (wasteResult.received > 0) result.datesSynced += 1;
    }

    await finishRun(runId, "success", result);
    await auditSync(input.organizationId, input.userId, runId, result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Error desconocido";
    result.errors.push(message);
    await finishRun(runId, "failed", result, message);
    throw error;
  }
}

async function saveLoadedRegistryDocuments(
  input: SyncInput,
  result: SyncResult,
  loaded: LoadedDateData
) {
  for (const document of loaded.registryDocuments) {
    try {
      const parsed = parseDocument(document, input.date, loaded.catalog);
      const upsert = await saveDocument(input.organizationId, input.branchId, parsed);
      result.recordsCreated += upsert.created ? 1 : 0;
      result.recordsUpdated += upsert.created ? 0 : 1;
      result.itemRows += parsed.items.length;
    } catch (error) {
      result.recordsRejected += 1;
      result.errors.push(error instanceof Error ? error.message : "Error desconocido");
    }
  }

  const fallbackResult = await saveListingDocumentsBulk(input.branchId, input.date, loaded.registryFallbackEntries);
  result.recordsCreated += fallbackResult.created;
  result.recordsUpdated += fallbackResult.updated;

  if (loaded.registryFallbackEntries.length > 0) {
    result.warnings.push(
      "Dulce Hora limito temporalmente el detalle de algunos comprobantes; se completo la venta desde el listado."
    );
  }

  result.recordsRejected += loaded.registryErrors.length;
  result.errors.push(...loaded.registryErrors);
}

async function saveListingDocumentsBulk(branchId: string, date: string, entries: RegistryEntry[]) {
  if (entries.length === 0) return { created: 0, updated: 0 };

  const documents = entries.map((entry) => parseListingDocument(entry, date));
  const externalIds = documents.map((document) => document.externalId);
  const existing = await db.query<{ external_id: string }>(
    `select external_id
     from sales_documents
     where branch_id = $1 and external_id = any($2::text[])`,
    [branchId, externalIds]
  );
  const existingIds = new Set(existing.rows.map((row) => row.external_id));
  const values: unknown[] = [];
  const placeholders = documents.map((document, index) => {
    const base = index * 14;
    values.push(
      randomUUID(),
      branchId,
      document.externalId,
      `${branchId}|${document.externalId}`,
      document.documentNumber,
      document.documentType,
      document.saleDate,
      document.saleTime,
      document.discount,
      document.total,
      document.paymentMethod,
      document.status,
      "dulce-hora-panel",
      JSON.stringify(document.rawData)
    );
    return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, null, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}::jsonb)`;
  });

  await db.query(
    `insert into sales_documents
      (id, branch_id, external_id, dedupe_key, document_number, document_type, sale_date,
       sale_time, subtotal, discount, total, payment_method, status, source, raw_data)
     values ${placeholders.join(", ")}
     on conflict (branch_id, external_id) where external_id is not null do update
     set document_number = coalesce(excluded.document_number, sales_documents.document_number),
         document_type = excluded.document_type,
         sale_date = excluded.sale_date,
         sale_time = excluded.sale_time,
         subtotal = coalesce(excluded.subtotal, sales_documents.subtotal),
         discount = excluded.discount,
         total = excluded.total,
         payment_method = excluded.payment_method,
         status = excluded.status,
         source = excluded.source,
         raw_data = case
           when sales_documents.raw_data ? 'detalle' then sales_documents.raw_data
           else excluded.raw_data
         end,
         imported_at = now()`,
    values
  );

  return {
    created: documents.filter((document) => !existingIds.has(document.externalId)).length,
    updated: documents.filter((document) => existingIds.has(document.externalId)).length
  };
}

async function loadDateData(
  credentials: DulceHoraCredentials,
  date: string,
  options: { includeWaste: boolean; includeStatistics?: boolean; branchId?: string }
): Promise<LoadedDateData> {
  return withDulceHoraSession(credentials, async (client) => {
    const warnings: string[] = [];
    const includeStatistics = options.includeStatistics ?? true;
    const registryDetailLimit = readRegistryDetailLimit();
    const registryEntries = await client.fetchRegistry(date);
    const statistics = includeStatistics ? await fetchStatisticsSafely(client, warnings) : null;
    const wastePayload = options.includeWaste
      ? await fetchWastePayloadSafely(client, warnings)
      : emptyWastePayload();
    const catalog = statistics
      ? await catalogFromStatistics(client, statistics, warnings)
      : registryDetailLimit > 0
        ? await fetchCatalogSafely(client, warnings)
        : new Map<string, ProductCatalogItem>();
    const statisticsEntries = statistics?.documents.filter((document) => documentDate(document) === date) ?? [];
    const loaded: LoadedDateData = {
      catalog,
      wastePayload,
      statisticsEntries,
      registryEntries,
      registryDocuments: [],
      registryFallbackEntries: [],
      registryErrors: [],
      warnings
    };

    if (!includeStatistics) {
      await loadRegistryDetails(client, loaded, registryEntries, options.branchId, registryDetailLimit);
      return loaded;
    }

    if (statisticsEntries.length > 0) {
      const statisticsKeys = new Set(statisticsEntries.map(statisticsEntryKey));
      await loadRegistryDetails(
        client,
        loaded,
        registryEntries.filter((entry) => !statisticsKeys.has(registryEntryKey(entry))),
        options.branchId,
        registryDetailLimit
      );
      return loaded;
    }

    await loadRegistryDetails(client, loaded, registryEntries, options.branchId, registryDetailLimit);

    return loaded;
  });
}

async function fetchStatisticsSafely(
  client: DulceHoraClient,
  warnings: string[]
): Promise<DulceHoraStatisticsPayload | null> {
  try {
    return await client.fetchStatistics();
  } catch (error) {
    if (!isServerlessRuntime()) throw error;
    warnings.push(
      "No se pudo leer estadisticas completas de Dulce Hora; se completo la venta desde el listado diario."
    );
    return null;
  }
}

async function catalogFromStatistics(
  client: DulceHoraClient,
  statistics: DulceHoraStatisticsPayload,
  warnings: string[]
) {
  if (statistics.catalog.size > 0) return statistics.catalog;
  try {
    return await client.fetchCatalog();
  } catch (error) {
    if (!isServerlessRuntime()) throw error;
    warnings.push(
      "No se pudo leer el catalogo completo de Dulce Hora; los productos se completaran en una sincronizacion posterior."
    );
    return new Map<string, ProductCatalogItem>();
  }
}

async function fetchCatalogSafely(client: DulceHoraClient, warnings: string[]) {
  try {
    return await client.fetchCatalog();
  } catch (error) {
    if (!isServerlessRuntime()) throw error;
    warnings.push(
      "No se pudo leer el catalogo completo de Dulce Hora; los productos se completaran en una sincronizacion posterior."
    );
    return new Map<string, ProductCatalogItem>();
  }
}

async function fetchWastePayloadSafely(client: DulceHoraClient, warnings: string[]) {
  try {
    return await client.fetchWasteRecords();
  } catch (error) {
    if (!isServerlessRuntime()) throw error;
    warnings.push(
      "No se pudieron leer las mermas en esta pasada; ventas quedo sincronizado y mermas se puede reintentar aparte."
    );
    return emptyWastePayload();
  }
}

function emptyWastePayload(): DulceHoraWastePayload {
  return {
    products: new Map(),
    events: []
  };
}

async function loadRegistryDetails(
  client: DulceHoraClient,
  loaded: LoadedDateData,
  entries: RegistryEntry[],
  branchId?: string,
  detailLimit = readRegistryDetailLimit()
) {
  const prioritizedEntries = await prioritizeEntriesForDetail(branchId, entries);

  for (const [index, entry] of prioritizedEntries.entries()) {
    if (index >= detailLimit) {
      loaded.registryFallbackEntries.push(entry);
      continue;
    }
    try {
      loaded.registryDocuments.push(await fetchDocumentWithRetry(client, entry));
    } catch (error) {
      if (error instanceof DulceHoraAuthenticationError) {
        throw error;
      }
      if (error instanceof DulceHoraRateLimitError) {
        loaded.registryFallbackEntries.push(entry);
        continue;
      }
      loaded.registryErrors.push(error instanceof Error ? error.message : "Error desconocido");
    }
  }
}

function readRegistryDetailLimit() {
  return readNonNegativeIntegerEnv(
    "DULCE_HORA_MISSING_DETAIL_LIMIT",
    isServerlessRuntime() ? 0 : 60
  );
}

async function prioritizeEntriesForDetail(branchId: string | undefined, entries: RegistryEntry[]) {
  if (!branchId || entries.length === 0) return entries;

  const keys = entries.map((entry) => registryEntryKey(entry));
  const rows = await db.query<{ external_id: string; item_count: string }>(
    `select sd.external_id, count(si.id)::text as item_count
     from sales_documents sd
     left join sale_items si on si.sales_document_id = sd.id
     where sd.branch_id = $1 and sd.external_id = any($2::text[])
     group by sd.id, sd.external_id`,
    [branchId, keys]
  );
  const itemCounts = new Map(rows.rows.map((row) => [row.external_id, Number(row.item_count)]));

  return entries
    .map((entry, index) => ({ entry, index, itemCount: itemCounts.get(registryEntryKey(entry)) }))
    .sort((left, right) => {
      const leftScore = left.itemCount === undefined ? 0 : left.itemCount === 0 ? 1 : 2;
      const rightScore = right.itemCount === undefined ? 0 : right.itemCount === 0 ? 1 : 2;
      return leftScore - rightScore || left.index - right.index;
    })
    .map((item) => item.entry);
}

async function entriesNeedingDetail(branchId: string, entries: RegistryEntry[]) {
  if (entries.length === 0) return entries;

  const keys = entries.map((entry) => registryEntryKey(entry));
  const rows = await db.query<{ external_id: string; item_count: string }>(
    `select sd.external_id, count(si.id)::text as item_count
     from sales_documents sd
     left join sale_items si on si.sales_document_id = sd.id
     where sd.branch_id = $1 and sd.external_id = any($2::text[])
     group by sd.id, sd.external_id`,
    [branchId, keys]
  );
  const itemCounts = new Map(rows.rows.map((row) => [row.external_id, Number(row.item_count)]));

  return entries.filter((entry) => {
    const itemCount = itemCounts.get(registryEntryKey(entry));
    return itemCount === undefined || itemCount === 0;
  });
}

async function entriesNeedingDetailFromDatabase(
  branchId: string,
  date: string
): Promise<{ totalMissing: number; entries: RegistryEntry[] }> {
  const rows = await db.query<{ external_id: string; total_missing: string }>(
    `select sd.external_id,
            count(*) over()::text as total_missing
     from sales_documents sd
     where sd.branch_id = $1
       and sd.sale_date = $2
       and sd.source = 'dulce-hora-panel'
       and sd.external_id is not null
       and sd.external_id ~ '^[A-Z]:'
       and coalesce(sd.raw_data->>'_detailVerified', 'false') <> 'true'
       and not exists (
         select 1
         from sale_items si
         where si.sales_document_id = sd.id
       )
     order by sd.sale_time nulls last, sd.imported_at, sd.external_id`,
    [branchId, date]
  );
  return {
    totalMissing: Number(rows.rows[0]?.total_missing ?? 0),
    entries: rows.rows.map((row) => {
      const separator = row.external_id.indexOf(":");
      return {
        displayType: row.external_id.slice(0, separator),
        externalId: row.external_id.slice(separator + 1),
        cells: []
      };
    })
  };
}

async function entriesNeedingDetailBacklogFromDatabase(
  branchId: string,
  dateFrom: string,
  dateTo: string,
  limit: number
): Promise<{
  totalMissing: number;
  entries: Array<{ date: string; entry: RegistryEntry }>;
}> {
  if (limit <= 0) return { totalMissing: 0, entries: [] };

  const rows = await db.query<{ sale_date: string; external_id: string; total_missing: string }>(
    `select sd.sale_date::text as sale_date,
            sd.external_id,
            count(*) over()::text as total_missing
     from sales_documents sd
     where sd.branch_id = $1
       and sd.sale_date >= $2
       and sd.sale_date <= $3
       and sd.source = 'dulce-hora-panel'
       and sd.external_id is not null
       and sd.external_id ~ '^[A-Z]:'
       and coalesce(sd.raw_data->>'_detailVerified', 'false') <> 'true'
       and not exists (
         select 1
         from sale_items si
         where si.sales_document_id = sd.id
       )
     order by sd.sale_date desc, sd.sale_time nulls last, sd.imported_at, sd.external_id
     limit $4`,
    [branchId, dateFrom, dateTo, limit]
  );

  return {
    totalMissing: Number(rows.rows[0]?.total_missing ?? 0),
    entries: rows.rows.map((row) => {
      const separator = row.external_id.indexOf(":");
      return {
        date: row.sale_date,
        entry: {
          displayType: row.external_id.slice(0, separator),
          externalId: row.external_id.slice(separator + 1),
          cells: []
        }
      };
    })
  };
}

async function successfulBaseSyncDates(branchId: string, dateFrom: string, dateTo: string) {
  const rows = await db.query<{ date: string }>(
    `select distinct al.new_value->>'date' as date
     from audit_logs al
     join sync_runs sr on sr.id = al.entity_id
     where al.action = 'sync.dulce_hora.date'
       and al.entity = 'sync_runs'
       and sr.branch_id = $1
       and sr.integration = 'dulce-hora-panel'
       and sr.status = 'success'
       and al.new_value->>'date' >= $2
       and al.new_value->>'date' <= $3`,
    [branchId, dateFrom, dateTo]
  );
  return rows.rows.map((row) => row.date);
}

async function catalogFromDatabase(organizationId: string): Promise<Map<string, ProductCatalogItem>> {
  const rows = await db.query<{
    external_id: string | null;
    product_id: string;
    canonical_name: string;
    category: string | null;
  }>(
    `select pa.external_id, p.id as product_id, p.canonical_name, c.name as category
     from product_aliases pa
     join products p on p.id = pa.product_id
     left join categories c on c.id = p.category_id
     where p.organization_id = $1
       and pa.source = 'dulce-hora-panel'
       and pa.external_id is not null`,
    [organizationId]
  );
  const catalog = new Map<string, ProductCatalogItem>();
  for (const row of rows.rows) {
    if (!row.external_id) continue;
    const [source, id] = row.external_id.split(":", 2);
    if ((source !== "product" && source !== "custom") || !id) continue;
    catalog.set(row.external_id, {
      source,
      id,
      name: row.canonical_name,
      productId: row.product_id,
      category: row.category ?? undefined
    });
  }
  return catalog;
}

function readDetailHydrationLimit(inputLimit?: number) {
  if (inputLimit !== undefined && Number.isFinite(inputLimit) && inputLimit >= 0) {
    return Math.floor(inputLimit);
  }
  return readNonNegativeIntegerEnv("DULCE_HORA_DETAIL_HYDRATION_LIMIT", isServerlessRuntime() ? 3 : 80);
}

function registryEntryKey(entry: RegistryEntry) {
  return `${entry.displayType}:${entry.externalId}`;
}

function statisticsEntryKey(detail: Record<string, unknown>) {
  return `${listingTypeFromDetail(detail.tipo)}:${String(detail.id ?? "")}`;
}

async function withDulceHoraSession<T>(
  credentials: DulceHoraCredentials,
  callback: (client: DulceHoraClient) => Promise<T>
): Promise<T> {
  const retries = Number(process.env.DULCE_HORA_AUTH_RETRIES ?? 2);
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const client = new DulceHoraClient(credentials);
    try {
      await client.login();
      return await callback(client);
    } catch (error) {
      lastError = error;
      if (!(error instanceof DulceHoraAuthenticationError) || attempt === retries) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
    }
  }

  throw lastError instanceof Error ? lastError : new Error("No se pudo autenticar con Dulce Hora");
}

async function fetchDocumentWithRetry(client: DulceHoraClient, entry: RegistryEntry) {
  const defaultRetries = isServerlessRuntime() ? 0 : 1;
  const retries = Number(process.env.DULCE_HORA_RATE_LIMIT_RETRIES ?? defaultRetries);
  const pauseMs = Number(process.env.DULCE_HORA_RATE_LIMIT_PAUSE_MS ?? 65000);

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await client.fetchDocument(entry);
    } catch (error) {
      if (!(error instanceof DulceHoraRateLimitError) || attempt === retries) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }

  throw new DulceHoraRateLimitError();
}

function readNonNegativeIntegerEnv(name: string, fallback: number) {
  const parsed = Number(process.env[name] ?? fallback);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function isServerlessRuntime() {
  return (
    process.env.DULCE_HORA_SERVERLESS === "true" ||
    process.env.NETLIFY === "true" ||
    Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.LAMBDA_TASK_ROOT)
  );
}

function groupByDate(documents: Array<Record<string, unknown>>) {
  const grouped = new Map<string, Array<Record<string, unknown>>>();
  for (const document of documents) {
    const date = documentDate(document);
    if (!date) continue;
    const entries = grouped.get(date) ?? [];
    entries.push(document);
    grouped.set(date, entries);
  }
  return grouped;
}

function wasteDates(payload: DulceHoraWastePayload) {
  return payload.events
    .filter((event) => event.active)
    .map((event) => formatArgentinaDate(event.occurredAt))
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
}

function parseDocument(
  document: DulceHoraDocument,
  fallbackDate: string,
  catalog: Map<string, ProductCatalogItem>
): ParsedDocument {
  const detail = document.detail;
  const externalId = `${document.listing.displayType}:${String(detail.id ?? document.listing.externalId)}`;
  const tipo = detail.tipo ?? document.listing.displayType;
  const documentType = normalizeDocumentType(tipo);
  const fechaEvento = String(detail.fechaevento ?? detail.fecha ?? fallbackDate);
  const { saleDate, saleTime } = parseEventDate(fechaEvento, fallbackDate);
  const total = toNumber(detail.total);
  const discount = extractDiscount(detail.observaciones);
  const subtotal = detail.neto !== undefined ? toNumber(detail.neto) : total + discount;
  const documentNumber = formatDocumentNumber(detail);
  const status = statusFromDocument(tipo, detail.nc_factura);
  const rawItems = parseRawItems(detail.detalle);

  return {
    externalId,
    documentNumber,
    documentType,
    saleDate,
    saleTime,
    subtotal,
    discount,
    total,
    paymentMethod: detail.formaPago ? String(detail.formaPago) : null,
    status,
    rawData: detail,
    items: rawItems.map((raw) => parseItem(raw, catalog))
  };
}

function statisticsDocument(detail: Record<string, unknown>): DulceHoraDocument {
  return {
    listing: {
      externalId: String(detail.id ?? ""),
      displayType: listingTypeFromDetail(detail.tipo),
      cells: []
    },
    detail
  };
}

function parseListingDocument(entry: RegistryEntry, fallbackDate: string): ParsedDocument {
  const { saleDate, saleTime } = parseListingDate(entry.cells[0] ?? "", fallbackDate);
  return {
    externalId: `${entry.displayType}:${entry.externalId}`,
    documentNumber: entry.cells[2] || null,
    documentType: normalizeDocumentType(entry.displayType),
    saleDate,
    saleTime,
    subtotal: null,
    discount: 0,
    total: parseMoney(entry.cells[3] ?? "0"),
    paymentMethod: entry.cells[4] || null,
    status: "active",
    rawData: {
      listing: entry,
      detailUnavailable: true
    },
    items: []
  };
}

function parseItem(raw: unknown, catalog: Map<string, ProductCatalogItem>): ParsedItem {
  const row = Array.isArray(raw) ? raw : [];
  const productId = String(row[5] ?? row[3] ?? "");
  const source: ParsedItem["source"] = catalog.has(`product:${productId}`) ? "product" : "custom";
  const catalogItem = catalog.get(`${source}:${productId}`);
  const lineTotal = toNumber(row[1]);
  const quantity = toNumber(row[4]) || 1;
  const unitPrice = quantity > 0 ? lineTotal / quantity : null;

  return {
    externalProductId: `${source}:${productId}`,
    source,
    originalName: catalogItem?.name ?? `Producto externo ${source}:${productId}`,
    category: catalogItem?.category,
    quantity,
    unitPrice,
    discount: 0,
    lineTotal,
    raw
  };
}

async function saveDocument(
  organizationId: string,
  branchId: string,
  document: ParsedDocument,
  knownProducts?: Map<string, { id: string; name: string }>
) {
  return db.transaction(async (tx) => {
    const existing = await tx.query<{ id: string }>(
      `select id from sales_documents
       where branch_id = $1 and external_id = $2
       limit 1`,
      [branchId, document.externalId]
    );

    const documentId = existing.rows[0]?.id ?? randomUUID();
    const created = existing.rows.length === 0;
    const dedupeKey = `${branchId}|${document.externalId}`;
    const preserveExistingItems = document.items.length === 0 && document.rawData.detailUnavailable === true;

    if (created) {
      await tx.query(
        `insert into sales_documents
          (id, branch_id, external_id, dedupe_key, document_number, document_type, sale_date,
           sale_time, subtotal, discount, total, payment_method, status, source, raw_data)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'dulce-hora-panel', $14)`,
        [
          documentId,
          branchId,
          document.externalId,
          dedupeKey,
          document.documentNumber,
          document.documentType,
          document.saleDate,
          document.saleTime,
          document.subtotal,
          document.discount,
          document.total,
          document.paymentMethod,
          document.status,
          JSON.stringify(document.rawData)
        ]
      );
    } else {
      await tx.query(
        `update sales_documents
         set document_number = $3,
             document_type = $4,
             sale_date = $5,
             sale_time = $6,
             subtotal = $7,
             discount = $8,
             total = $9,
             payment_method = $10,
             status = $11,
             raw_data = case when $13 and raw_data ? 'detalle' then raw_data else $12 end,
             imported_at = now()
         where id = $1 and branch_id = $2`,
        [
          documentId,
          branchId,
          document.documentNumber,
          document.documentType,
          document.saleDate,
          document.saleTime,
          document.subtotal,
          document.discount,
          document.total,
          document.paymentMethod,
          document.status,
          JSON.stringify(document.rawData),
          preserveExistingItems
        ]
      );
      if (!preserveExistingItems) {
        await tx.query("delete from sale_items where sales_document_id = $1", [documentId]);
      }
    }

    if (!preserveExistingItems) {
      const rows: Array<{
        id: string;
        external_product_id: string;
        original_name: string;
        normalized_product_id: string;
        quantity: number;
        unit_price: number | null;
        discount: number;
        line_total: number;
      }> = [];
      for (const item of document.items) {
        const known = knownProducts?.get(item.externalProductId);
        const productId = known && (known.name === item.originalName || item.originalName.startsWith("Producto externo"))
          ? known.id
          : await ensureProduct(tx, organizationId, item);
        rows.push({
          id: randomUUID(),
          external_product_id: item.externalProductId,
          original_name: item.originalName,
          normalized_product_id: productId,
          quantity: item.quantity,
          unit_price: item.unitPrice,
          discount: item.discount,
          line_total: item.lineTotal
        });
      }
      if (rows.length > 0) {
        await tx.query(
          `insert into sale_items
            (id, sales_document_id, external_product_id, original_name, normalized_product_id,
             quantity, unit_price, discount, line_total)
           select line.id, $1, line.external_product_id, line.original_name,
                  line.normalized_product_id, line.quantity, line.unit_price, line.discount, line.line_total
           from jsonb_to_recordset($2::jsonb) as line(
             id text, external_product_id text, original_name text, normalized_product_id text,
             quantity numeric, unit_price numeric, discount numeric, line_total numeric
           )`,
          [documentId, JSON.stringify(rows)]
        );
      }
    }

    return { created };
  });
}

async function saveWasteRecords(
  organizationId: string,
  branchId: string,
  date: string,
  payload: DulceHoraWastePayload
) {
  const records = parseWasteRecords(date, payload);
  let created = 0;
  let updated = 0;

  await db.transaction(async (tx) => {
    for (const record of records) {
      const productId = await ensureWasteProduct(tx, organizationId, record);
      const existing = await tx.query<{ id: string }>(
        `select id from waste_records
         where branch_id = $1 and external_id = $2
         limit 1`,
        [branchId, record.externalId]
      );

      if (existing.rows[0]?.id) {
        await tx.query(
          `update waste_records
           set date = $3,
               product_id = $4,
               quantity = $5,
               unit_cost = $6,
               total_cost = $7,
               notes = $8,
               source = 'dulce-hora-panel',
               external_event_id = $9,
               user_name = $10,
               raw_data = $11
           where id = $1 and branch_id = $2`,
          [
            existing.rows[0].id,
            branchId,
            record.date,
            productId,
            record.quantity,
            record.unitCost,
            record.totalCost,
            wasteNotes(record),
            record.externalEventId,
            record.userName,
            JSON.stringify(record.rawData)
          ]
        );
        updated += 1;
      } else {
        await tx.query(
          `insert into waste_records
            (id, branch_id, date, product_id, quantity, unit_cost, total_cost, notes,
             source, external_id, external_event_id, user_name, raw_data)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 'dulce-hora-panel', $9, $10, $11, $12)`,
          [
            randomUUID(),
            branchId,
            record.date,
            productId,
            record.quantity,
            record.unitCost,
            record.totalCost,
            wasteNotes(record),
            record.externalId,
            record.externalEventId,
            record.userName,
            JSON.stringify(record.rawData)
          ]
        );
        created += 1;
      }
    }
  });

  return { received: records.length, created, updated };
}

function parseWasteRecords(date: string, payload: DulceHoraWastePayload): ParsedWasteRecord[] {
  const records: ParsedWasteRecord[] = [];

  for (const event of payload.events) {
    if (!event.active || formatArgentinaDate(event.occurredAt) !== date) continue;

    event.lines.forEach((line, index) => {
      const product = payload.products.get(line.productId);
      const totalCost = line.totalCost;
      records.push({
        externalId: `${event.id}:${line.productId}:${index}`,
        externalEventId: event.id,
        date,
        productExternalId: `local:${line.productId}`,
        productName: product?.name ?? `Producto desperdicio ${line.productId}`,
        category: product?.category,
        quantity: line.quantity,
        unitCost: line.quantity > 0 ? totalCost / line.quantity : null,
        totalCost,
        userName: event.userName,
        rawData: { event: event.raw, line: line.raw }
      });
    });
  }

  return records;
}

async function ensureWasteProduct(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  organizationId: string,
  record: ParsedWasteRecord
) {
  const alias = await tx.query<{ product_id: string }>(
    `select product_id
     from product_aliases
     where source = 'dulce-hora-waste' and external_id = $1
     limit 1`,
    [record.productExternalId]
  );
  if (alias.rows[0]?.product_id) return alias.rows[0].product_id;

  const categoryId = record.category ? await ensureCategory(tx, organizationId, record.category) : null;
  const existing = await tx.query<{ id: string }>(
    `select id from products
     where organization_id = $1 and canonical_name = $2
     limit 1`,
    [organizationId, record.productName]
  );
  const productId = existing.rows[0]?.id ?? randomUUID();

  if (existing.rows.length === 0) {
    await tx.query(
      `insert into products (id, organization_id, canonical_name, category_id, cost, active)
       values ($1, $2, $3, $4, $5, true)`,
      [productId, organizationId, record.productName, categoryId, record.unitCost]
    );
  }

  await tx.query(
    `insert into product_aliases (id, product_id, source, external_name, external_id)
     values ($1, $2, 'dulce-hora-waste', $3, $4)
     on conflict do nothing`,
    [randomUUID(), productId, record.productName, record.productExternalId]
  );

  return productId;
}

async function ensureProduct(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  organizationId: string,
  item: ParsedItem
) {
  const alias = await tx.query<{ product_id: string }>(
    `select pa.product_id
     from product_aliases pa
     where pa.source = 'dulce-hora-panel' and pa.external_id = $1
     limit 1`,
    [item.externalProductId]
  );
  if (alias.rows[0]?.product_id) {
    await refreshProductName(tx, organizationId, alias.rows[0].product_id, item);
    return alias.rows[0].product_id;
  }

  const categoryId = item.category ? await ensureCategory(tx, organizationId, item.category) : null;
  const existing = await tx.query<{ id: string }>(
    `select id from products
     where organization_id = $1 and canonical_name = $2
     limit 1`,
    [organizationId, item.originalName]
  );
  const productId = existing.rows[0]?.id ?? randomUUID();

  if (existing.rows.length === 0) {
    await tx.query(
      `insert into products (id, organization_id, canonical_name, category_id, cost, active)
       values ($1, $2, $3, $4, null, true)`,
      [productId, organizationId, item.originalName, categoryId]
    );
  }

  await tx.query(
    `insert into product_aliases (id, product_id, source, external_name, external_id)
     values ($1, $2, 'dulce-hora-panel', $3, $4)
     on conflict do nothing`,
    [randomUUID(), productId, item.originalName, item.externalProductId]
  );

  return productId;
}

async function refreshProductName(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  organizationId: string,
  productId: string,
  item: ParsedItem
) {
  if (item.originalName.startsWith("Producto externo")) return;

  const existing = await tx.query<{ canonical_name: string; category_id: string | null }>(
    `select canonical_name, category_id
     from products
     where id = $1 and organization_id = $2
     limit 1`,
    [productId, organizationId]
  );
  const product = existing.rows[0];
  if (!product || !product.canonical_name.startsWith("Producto externo")) return;

  const productWithName = await tx.query<{ id: string }>(
    `select id
     from products
     where organization_id = $1
       and canonical_name = $2
       and id <> $3
     limit 1`,
    [organizationId, item.originalName, productId]
  );
  const targetProductId = productWithName.rows[0]?.id;
  if (targetProductId) {
    await tx.query(
      `update sale_items
       set normalized_product_id = $2
       where normalized_product_id = $1`,
      [productId, targetProductId]
    );
    await tx.query(
      `delete from product_aliases
       where product_id = $1 and source = 'dulce-hora-panel'`,
      [productId]
    );
    return;
  }

  const categoryId = item.category ? await ensureCategory(tx, organizationId, item.category) : product.category_id;
  await tx.query(
    `update products
     set canonical_name = $3,
         category_id = $4
     where id = $1 and organization_id = $2`,
    [productId, organizationId, item.originalName, categoryId]
  );
}

async function ensureCategory(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  organizationId: string,
  name: string
) {
  const existing = await tx.query<{ id: string }>(
    `select id from categories
     where organization_id = $1 and name = $2
     limit 1`,
    [organizationId, name]
  );
  if (existing.rows[0]?.id) return existing.rows[0].id;

  const id = randomUUID();
  await tx.query(
    `insert into categories (id, organization_id, name, target_margin, active)
     values ($1, $2, $3, null, true)`,
    [id, organizationId, name]
  );
  return id;
}

async function finishRun(runId: string, status: string, result: SyncResult, errorMessage?: string) {
  await db.query(
    `update sync_runs
     set finished_at = now(),
         status = $2,
         records_received = $3,
         records_created = $4,
         records_updated = $5,
         error_message = $6
     where id = $1`,
    [
      runId,
      status,
      result.recordsReceived,
      result.recordsCreated,
      result.recordsUpdated,
      errorMessage ?? (result.errors.length > 0 ? result.errors.slice(0, 3).join(" | ") : null)
    ]
  );
}

async function auditSync(organizationId: string, userId: string, runId: string, result: SyncResult) {
  await db.query(
    `insert into audit_logs
      (id, organization_id, user_id, action, entity, entity_id, previous_value, new_value)
     values ($1, $2, $3, 'sync.dulce_hora.date', 'sync_runs', $4, null, $5)`,
    [randomUUID(), organizationId, userId, runId, JSON.stringify(result)]
  );
}

function parseRawItems(value: unknown) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];

  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseEventDate(value: string, fallbackDate: string) {
  if (hasExplicitTimezone(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) {
      return formatArgentinaDateTime(date, fallbackDate);
    }
  }

  const match = value.match(/^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{2}:\d{2}:\d{2}))?/);
  return {
    saleDate: match?.[1] ?? fallbackDate,
    saleTime: match?.[2] ?? null
  };
}

function hasExplicitTimezone(value: string) {
  return /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
}

function formatArgentinaDateTime(date: Date, fallbackDate: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23"
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";

  const saleDate = `${get("year")}-${get("month")}-${get("day")}`;
  return {
    saleDate: /^\d{4}-\d{2}-\d{2}$/.test(saleDate) ? saleDate : fallbackDate,
    saleTime: `${get("hour")}:${get("minute")}:${get("second")}`
  };
}

function parseListingDate(value: string, fallbackDate: string) {
  const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}),\s*(\d{2}:\d{2}:\d{2})/);
  if (!match) return { saleDate: fallbackDate, saleTime: null };

  return {
    saleDate: `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`,
    saleTime: match[4]
  };
}

function parseMoney(value: string) {
  const normalized = value.replace(/[^\d,.-]/g, "").replaceAll(".", "").replace(",", ".");
  return toNumber(normalized);
}

function formatDocumentNumber(detail: Record<string, unknown>) {
  const numero = detail.numero !== undefined ? String(detail.numero) : null;
  if (!numero) return null;
  if (detail.ptoventa === undefined) return numero;
  return `${String(detail.ptoventa).padStart(3, "0")}-${numero.padStart(7, "0")}`;
}

function normalizeDocumentType(tipo: unknown) {
  const value = String(tipo);
  const labels: Record<string, string> = {
    "1": "Factura A",
    "3": "Nota de credito A",
    "6": "Factura B",
    "8": "Nota de credito B",
    "11": "Factura C",
    "13": "Nota de credito C",
    C: "Comprobante C",
    X: "Comanda",
    S: "Senia"
  };
  return labels[value] ?? value;
}

export function listingTypeFromDetail(tipo: unknown) {
  const value = String(tipo);
  if (["6", "8"].includes(value)) return "B";
  if (["1", "3", "11", "13"].includes(value)) return "C";
  return value;
}

function documentDate(detail: Record<string, unknown>) {
  const fecha = String(detail.fecha ?? "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return fecha;
  const fechaEvento = String(detail.fechaevento ?? "");
  return parseEventDate(fechaEvento, "").saleDate;
}

function statusFromDocument(tipo: unknown, ncFactura: unknown) {
  if (["3", "8", "13"].includes(String(tipo))) return "credit_note";
  if (ncFactura !== null && ncFactura !== undefined && String(ncFactura) !== "") return "credited";
  return "active";
}

function extractDiscount(value: unknown) {
  if (typeof value !== "string") return 0;
  try {
    const observations = JSON.parse(value) as { descuento?: { estado?: boolean; monto?: number } };
    return observations.descuento?.estado ? toNumber(observations.descuento.monto) : 0;
  } catch {
    return 0;
  }
}

function toNumber(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatArgentinaDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function wasteNotes(record: Pick<ParsedWasteRecord, "userName">) {
  return record.userName ? `Usuario Dulce Hora: ${record.userName}` : null;
}

export async function getDefaultBranch(organizationId: string) {
  return queryOne<{ id: string; name: string }>(
    `select id, name
     from branches
     where organization_id = $1 and active = true
     order by created_at
     limit 1`,
    [organizationId]
  );
}
