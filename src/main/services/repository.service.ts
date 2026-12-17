/**
 * REPOSITORY SERVICE (Domain Facade)
 *
 * PURPOSE:
 * This is the high-level API for library data. It acts as a "Facade" that abstracts 
 * the complexity of our multi-table database schema away from the rest of the app.
 *
 * PRIMARY RESPONSIBILITIES:
 * 1. Assembler: Combines raw data from physical repositories (Items, MediaEntities, UserState, Settings)
 *    into fully-formed, logical LibraryItem objects using Mappers.
 * 2. Transaction Coordinator: Manages atomic updates that span multiple tables.
 * 3. Query Abstraction: Uses the Query Builder to handle complex, joined SQL searches.
 *
 * WHAT THIS IS NOT (Avoid Bloat):
 * - NOT a place for raw SQL strings. All SQL must reside in specialized .repo.ts files.
 * - NOT a place for feature logic (Scanners, TV Structure, Next Up, etc.). Those belong in 
 *   orchestration services (LibraryService, MetadataService).
 *
 * WHEN TO BYPASS:
 * - Use specialized repos (e.g., itemsRepo, metadataRepo) directly when performing 
 *   performance-critical "bulk surgery" or isolated table operations that do not 
 *   require the overhead of logical LibraryItem mapping.
 */
import { EFFECTIVE_METADATA } from '../database/item-metadata.sql'
import { getDb, initializeDatabase, runTransaction } from '../database/client'
import { mapRowToLibraryItem } from '../database/mappers'
import { buildFindQuery, type FindOptions } from '../database/query-builder'
import { ITEM_READ_MODEL } from '../database/media-read-model.sql'
import { ensureUpToDate } from './account-filter.service'
import { getCurrentAccountId } from '../request-context'
import * as itemsRepo from '../database/repositories/filesystem.repo'
import {
  ENTITY_COLUMNS_SQL,
  HOME_FOLDER_ID,
  HOME_CATEGORIES_ID,
  HOME_RECENTLY_ADDED_ID,
  HOME_GENRES_ID,
  HOME_ALL_MEDIA_ID
} from '../database/repositories/filesystem.repo'
import * as metadataRepo from '../database/repositories/metadata.repo'
import * as userRepo from '../database/repositories/user.repo'
import * as settingsRepo from '../database/repositories/settings.repo'
import type { LibraryItem, MediaFolder, MediaSource } from '@shared/types'
import { ENTITY_SCALAR_METADATA_KEYS } from '@shared/metadata-fields'

const log = (message: string): void => {
  console.log(`[${new Date().toISOString()}] [Repository Service] ${message}`)
}

// Bulk update state
let isBulkUpdating = false
export const getBulkUpdateStatus = (): boolean => isBulkUpdating
export const setBulkUpdateStatus = (status: boolean): void => {
  isBulkUpdating = status
}

// Re-export core database utilities
export { getDb, runTransaction } from '../database/client'
export { generateId, existsById, getItemPath, isItemHidden } from '../database/repositories/filesystem.repo'
export { REPOSITORY_SCHEMA, getValuesForKey, isValidField, ITEM_TABLE_FIELDS } from '../database/repo-definitions'
export { type FindOptions } from '../database/query-builder'
export { CORE_FIELDS } from '@shared/types'

// --- Lifecycle ---

export async function loadDb(): Promise<void> {
  log('Initializing SQLite database...')
  initializeDatabase()
}

export async function writeDb(): Promise<void> {
  // No-op for SQLite
}

export async function createNewDb(_rootNode: MediaFolder | null): Promise<void> {
  const db = getDb()
  db.transaction(() => {
    db.exec(`
      DELETE FROM item_virtual_tags;
      DELETE FROM item_tags;
      DELETE FROM media_locations;
      DELETE FROM media_items;
    `)
  })()
}

// Re-export stable home subfolder IDs so callers don't need a direct repo import.
export { HOME_CATEGORIES_ID, HOME_RECENTLY_ADDED_ID, HOME_GENRES_ID, HOME_ALL_MEDIA_ID } from '../database/repositories/filesystem.repo'

/**
 * Idempotent: ensures home subfolders and their initial view settings exist.
 * Uses INSERT OR IGNORE throughout — safe to call on every startup.
 * Returns true if home's view settings were inserted for the first time.
 */
export function ensureHomeDefaults(rootId: string): boolean {
  return runTransaction(() => {
    itemsRepo.ensureHomeVirtualFolder(rootId)

    const isFirstHomeRun = settingsRepo.initSettings(HOME_FOLDER_ID, {
      layout: 'sections',
      appliedGrouping: 'vt._home_category',
      childViewSettings: {
        layout: 'horizontal-grid',
        sortBy: 'random',
        overrides: {
          [HOME_CATEGORIES_ID]: { layout: 'button-grid', gridPosterSize: 220, scrollHorizontally: true, sortBy: 'alpha' },
          [HOME_GENRES_ID]: { layout: 'button-grid', gridPosterSize: 180, scrollHorizontally: false, sortBy: 'alpha' }
        }
      },
      sortTop: [HOME_CATEGORIES_ID, HOME_RECENTLY_ADDED_ID],
      sortBottom: [HOME_GENRES_ID]
    })

    if (!isFirstHomeRun) return false
    itemsRepo.ensureHomeChildren()

    settingsRepo.initSettings(HOME_CATEGORIES_ID, {
      layout: 'button-grid',
      gridPosterSize: 250,
      scrollHorizontally: false,
      appliedGrouping: 'vt._home_category',
      sortTop: [HOME_ALL_MEDIA_ID]
    })

    settingsRepo.initSettings(HOME_ALL_MEDIA_ID, {
      layout: 'sections',
      appliedGrouping: 'vt._home_category'
    })

    settingsRepo.initSettings(HOME_RECENTLY_ADDED_ID, {
      sortBy: 'date-added',
      sortDescending: true,
    })

    settingsRepo.initSettings(HOME_GENRES_ID, {
      layout: 'button-grid',
      gridPosterSize: 180,
      scrollHorizontally: false,
      appliedGrouping: 'genre'
    })

    return true
  })
}

export function ensureSourceRoot(source: MediaSource, resolvedAbsPath: string): void {
  itemsRepo.ensureLibraryVirtualRoot()
  itemsRepo.ensureSourceRoot(source.id, resolvedAbsPath)
  ensureHomeDefaults(itemsRepo.LIBRARY_ROOT_ID)
}

export function getHomeFolderId(): string {
  return HOME_FOLDER_ID
}

// --- Read Operations ---

export function getRoot(): MediaFolder | null {
  const row = itemsRepo.fetchRoot()
  return row ? (mapRowToLibraryItem(row) as MediaFolder) : null
}

export function getItemById(id: string): LibraryItem | null {
  const accountId = getCurrentAccountId()
  if (accountId) ensureUpToDate(accountId)
  const row = itemsRepo.fetchItemById(id, accountId)
  return row ? mapRowToLibraryItem(row) : null
}

export function findItemByPath(pathStr: string): LibraryItem | null {
  const row = itemsRepo.fetchItemByPath(pathStr)
  return row ? mapRowToLibraryItem(row) : null
}

export function findParent(id: string): MediaFolder | null {
  const row = itemsRepo.fetchParent(id)
  return row ? (mapRowToLibraryItem(row) as MediaFolder) : null
}

export function getChildren(
  parentId: string,
  fields?: string[],
  includeHidden = false,
  includeIgnored = false
): LibraryItem[] {
  return find({ where: { parentId }, fields, includeHidden, includeIgnored })
}

export function getChildrenForDetailView(parentId: string, fields?: string[]): LibraryItem[] {
  return getChildren(parentId, fields)
}

function buildItemIdScope(itemIds?: string[]): { sql: string; params: string[] } | null {
  if (!itemIds) return { sql: '', params: [] }
  if (itemIds.length === 0) return null
  return {
    sql: ' AND i.id IN (SELECT value FROM json_each(?))',
    params: [JSON.stringify(itemIds)]
  }
}

export function getTvShowsForStructuralSync(itemIds?: string[]): LibraryItem[] {
  const scope = buildItemIdScope(itemIds)
  if (!scope) return []

  const db = getDb()
  // SPEC(scan_architecture.md §Phase 2, line 163-169):
  //   process_tv_children is TRUE by default for TV shows.
  //   LEFT JOIN + IS NOT 0 treats NULL (no folder_settings row) as enabled.
  const rows = db
    .prepare(
      `
    SELECT i.*, ${ENTITY_COLUMNS_SQL}, f.process_tv_children
    FROM ${ITEM_READ_MODEL} i
    JOIN ${EFFECTIVE_METADATA} e ON i.id = e.item_id
    LEFT JOIN folder_settings f ON i.id = f.item_id
    WHERE i.type = 'folder'
      AND e.media_type = 'tv'
      AND i.is_missing = 0
      AND i.is_ignored = 0
      AND i.is_hidden = 0
      AND (f.process_tv_children IS NULL OR f.process_tv_children != 0)
      ${scope.sql}
  `
    )
    .all(...scope.params) as any[]
  return rows.map(mapRowToLibraryItem)
}

type EnrichmentItem = {
  item: LibraryItem; fileChangeRevision?: string; needsTmdbBackfill: boolean; airDatePassed?: boolean
}

export function getDiscoveryItemsForPhase2(itemIds?: string[]): EnrichmentItem[] {
  const scope = buildItemIdScope(itemIds)
  if (!scope) return []

  const db = getDb()
  // Identification is gated by the parent. A matched title can also be
  // refreshed after a file edit or backfilled with supplemental provider facts.
  const needsTmdbBackfill = `e.tmdb_id > 0 AND e.media_type IN ('movie', 'tv')
    AND e.tmdb_display_json IS NULL AND e.last_refreshed_at IS NOT NULL`
  const airDatePassed = `e.last_refreshed_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM media_entities e WHERE e.id = i.entity_id AND ${metadataRepo.AIR_DATE_PASSED_SQL})`
  // A season folder whose episodes were never fetched, for example after a failed request.
  const unfetchedSeason = `e.media_type = 'tv' AND e.tmdb_id > 0
    AND (f.process_tv_children IS NULL OR f.process_tv_children != 0) AND EXISTS (
    SELECT 1 FROM ${ITEM_READ_MODEL} s JOIN ${EFFECTIVE_METADATA} sm ON sm.item_id = s.id
    WHERE s.parent_id = i.id AND s.is_missing = 0 AND s.is_virtual = 0
      AND sm.media_type = 'season' AND sm.last_refreshed_at IS NULL)`
  const rows = db
    .prepare(
      `
    SELECT i.*, ${ENTITY_COLUMNS_SQL}, e.file_change_revision,
           (${needsTmdbBackfill}) AS needs_tmdb_backfill,
           (${airDatePassed}) AS air_date_passed,
           f.view_settings_json, f.retrieve_children_metadata, f.children_type_hint, f.process_tv_children
    FROM ${ITEM_READ_MODEL} i
    JOIN ${EFFECTIVE_METADATA} e ON i.id = e.item_id
    LEFT JOIN folder_settings f ON i.id = f.item_id
    LEFT JOIN folder_settings pf ON i.parent_id = pf.item_id
    WHERE (e.media_type IN ('movie', 'tv') OR e.media_type IS NULL)
      AND i.is_missing = 0
      AND i.is_ignored = 0
      AND i.is_hidden = 0
      AND (
        (e.last_refreshed_at IS NULL AND pf.retrieve_children_metadata = 1)
        OR (e.file_change_revision IS NOT NULL AND e.tmdb_id > 0)
        ${itemIds ? '' : `OR (${needsTmdbBackfill})`}
        OR (${airDatePassed})
        OR (${unfetchedSeason})
      )
      ${scope.sql}
  `
    )
    .all(...scope.params) as any[]

  return rows.map((row) => ({
    item: mapRowToLibraryItem(row),
    fileChangeRevision: row.file_change_revision ?? undefined,
    needsTmdbBackfill: Boolean(row.needs_tmdb_backfill),
    airDatePassed: Boolean(row.air_date_passed)
  }))
}

export function getAllDescendantsAsList(node: MediaFolder): LibraryItem[] {
  const rows = itemsRepo.fetchAllDescendantsRaw(node.id)
  return rows.map(mapRowToLibraryItem)
}

/** Items by ID in one query, with the account's watched state when given. */
export function getItemsByIds(ids: string[], userId?: string, fields?: string[]): LibraryItem[] {
  if (!ids.length) return []
  return find({
    compiledConditions: { sql: 'i.id IN (SELECT value FROM json_each(?))', params: [JSON.stringify(ids)], tables: new Set() },
    fields,
    includeHidden: true,
    includeIgnored: true,
    userId
  })
}

export function getEpisodeProgressForShow(showId: string, userId: string): import('../utils/continue-watching').EpisodeInfo[] {
  return itemsRepo.fetchEpisodeProgressForShow(showId, userId) as import('../utils/continue-watching').EpisodeInfo[]
}

export function getAncestorIdsForItems(itemIds: string[]): Record<string, string[]> {
  return itemsRepo.fetchAncestorIdsForItems(itemIds)
}

export function getAncestors(itemId: string): LibraryItem[] {
  const rows = itemsRepo.fetchAncestorsRaw(itemId)
  return rows.map(mapRowToLibraryItem)
}

export function find(options: FindOptions = {}): LibraryItem[] {
  const userId = options.userId ?? getCurrentAccountId()
  if (userId) ensureUpToDate(userId)
  const placed: FindOptions = { ...options, userId }
  if (Object.keys(options.placement?.after ?? {}).length) {
    // Rows placed after another row sort by that row's values. Read them first.
    const anchors = buildFindQuery({ ...placed, anchorKeysOnly: true })
    placed.anchorKeys = new Map(itemsRepo.rawFind(anchors.query, anchors.params)
      .map(({ id, ...keys }: Record<string, unknown>) => [id as string, Object.values(keys)]))
  }
  const { query, params } = buildFindQuery(placed)
  const rows = itemsRepo.rawFind(query, params)
  return rows.map(mapRowToLibraryItem)
}

/** A credited person by TMDB ID. */
export function getPerson(id: number) {
  return metadataRepo.fetchPerson(id)
}

export const relatedItemScores = metadataRepo.relatedItemScores

export { compileConditionGroups, descendantsCondition, personalTagCondition, watchedCondition } from '../database/query-builder'
export { getPersonalTags, replacePersonalTags, setPersonalTag, itemsWithPersonalTag, itemsWithTagKey } from '../database/repositories/personal-tag.repo'

/** Counts the rows find() would return without limit or offset. */
export function count(options: FindOptions = {}): number {
  const userId = options.userId ?? getCurrentAccountId()
  if (userId) ensureUpToDate(userId)
  const { query, params } = buildFindQuery({ ...options, userId, fields: ['id'], orderBy: undefined, placement: undefined, limit: undefined, offset: undefined })
  return (itemsRepo.rawFind(`SELECT COUNT(*) AS total FROM (${query})`, params)[0] as { total: number }).total
}

/** Finds the item whose ID is a UUID written without dashes, or starts with the given 32 hex digits. */
export function findItemIdByHexPrefix(hex: string): string | null {
  return itemsRepo.findItemIdByHexPrefix(hex)
}

/**
 * Builds a full tree structure for a folder and its descendants.
 */
export function getFullFolderTree(root: MediaFolder): MediaFolder {
  const allItems = getAllDescendantsAsList(root)
  const itemMap = new Map<string, LibraryItem>()
  itemMap.set(root.id, root)
  root.children = []

  for (const item of allItems) {
    itemMap.set(item.id, item)
    if (item.type === 'folder') item.children = []
  }

  for (const item of allItems) {
    const parent = item.parentId ? itemMap.get(item.parentId) : null
    if (parent && parent.type === 'folder') {
      if (!parent.children) parent.children = []
      parent.children.push(item)
    }
  }
  return root
}

export function getItemCredits(id: string): any | null {
  return metadataRepo.fetchCreditsByItemId(id)
}

// --- Write Operations ---

export function deleteItem(itemId: string): LibraryItem | null {
  const item = getItemById(itemId)
  if (!item) return null
  itemsRepo.deleteItem(itemId)
  return item
}

export function updateItemPathAndId(oldId: string, newRelativePath: string): LibraryItem | null {
  const sourceId = itemsRepo.getItemSourceId(oldId)
  if (!sourceId) return null
  itemsRepo.updateItemPathAndId(oldId, newRelativePath, sourceId)
  return getItemById(oldId)
}

/**
 * Orchestrates a multi-table update for a library item.
 * This is the "Service" level update logic.
 */
export function _updateItem(itemId: string, updates: Partial<LibraryItem>, options?: { skipFetch?: boolean }, userId?: string): LibraryItem | null {
  return runTransaction(() => {
    // 1. Invariant Enforcement
    const existingMeta = metadataRepo.fetchMetadataRow(itemId)
    const mediaType = updates.mediaType === undefined ? existingMeta?.media_type : updates.mediaType

    if (mediaType === 'tv') {
      ; (updates as any).seasonNumber = null
        ; (updates as any).episodeNumber = null
    } else if (mediaType === 'season') {
      ; (updates as any).episodeNumber = null
    }

    // 2. Perform Updates across Repositories
    if (updates.isHidden !== undefined || updates.isMissing !== undefined) {
      itemsRepo.updateItemVisibility(itemId, updates.isHidden, updates.isMissing)
    }

    const hasUserStateUpdate =
      updates.watched !== undefined ||
      updates.lastWatched !== undefined ||
      updates.continueWatchingDismissed !== undefined ||
      updates.nextUpDismissed !== undefined ||
      (updates as any).nextUpEpisodeId !== undefined

    if (hasUserStateUpdate) {
      if (!userId) throw new Error(`_updateItem: userId required when updating user state fields (itemId=${itemId})`)
      userRepo.updateUserState(itemId, userId, {
        watched: updates.watched,
        lastWatchedAt: updates.lastWatched,
        continueWatchingDismissed: updates.continueWatchingDismissed,
        nextUpDismissed: updates.nextUpDismissed,
        nextUpEpisodeId: (updates as any).nextUpEpisodeId
      })
    }

    // Effective metadata updates
    const metadataKeys = [
      ...ENTITY_SCALAR_METADATA_KEYS,
      'genres', 'tags'
    ]
    if (metadataKeys.some((k) => k in updates)) {
      metadataRepo.upsertMetadata(itemId, updates)
    }

    // Virtual Folder Filter
    if ((updates as any).filter !== undefined) {
      itemsRepo.updateFilterJson(itemId, (updates as any).filter ? JSON.stringify((updates as any).filter) : null)
    }

    // Folder Settings
    if (updates.viewSettings !== undefined || updates.folderSettings !== undefined) {
      settingsRepo.mergeSettings(itemId, {
        viewSettings: updates.viewSettings,
        folderSettings: updates.folderSettings
      })
    }

    return options?.skipFetch ? null : getItemById(itemId)
  })
}

// --- Utilities ---

export function isFieldLocked(item: LibraryItem, field: string): boolean {
  return item.lockedFields?.includes(field) ?? false
}

/** Fields that say what an item is. The other lockable fields describe it. */
const IDENTITY_FIELDS = ['tmdbId', 'mediaType', 'seasonNumber', 'episodeNumber']

/** The user decided what this item is, so no action on a parent may reset it. */
export function hasIdentityLock(item: LibraryItem): boolean {
  return IDENTITY_FIELDS.some((field) => isFieldLocked(item, field))
}

export function createTransferableCopy(item: LibraryItem): LibraryItem {
  return JSON.parse(JSON.stringify(item))
}

export async function createForDetailViewCopy(item: LibraryItem, _fields?: string[]): Promise<LibraryItem> {
  return createTransferableCopy(item)
}
