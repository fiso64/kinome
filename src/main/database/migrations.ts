import type { Database } from 'bun:sqlite'
import { migration as renameRuntimeToTmdbRuntime } from './migrations/0001_rename_runtime_to_tmdb_runtime'
import { migration as addMediaItemsAndLocations } from './migrations/0002_add_media_items_and_locations'
import { migration as addMediaItemsFts } from './migrations/0003_add_media_items_fts'
import { migration as retargetItemStateForeignKeys } from './migrations/0004_retarget_item_state_foreign_keys'
import { migration as addItemTags } from './migrations/0005_add_item_tags'
import { migration as dropLegacyItemsFts } from './migrations/0006_drop_legacy_items_fts'
import { migration as dropLegacyItemsTable } from './migrations/0007_drop_legacy_items_table'
import { migration as addItemMetadata } from './migrations/0008_add_item_metadata'
import { migration as canonicalProviderEntities } from './migrations/0009_canonical_provider_entities'
import { migration as selectedLocationPriority } from './migrations/0010_selected_location_priority'
import { migration as accountLocationVisibility } from './migrations/0011_account_location_visibility'
import { migration as dropEntityClassification } from './migrations/0012_drop_entity_classification'
import { migration as indexedLocationSelection } from './migrations/0013_indexed_location_selection'
import { migration as locationIdentityIndex } from './migrations/0014_location_identity_index'
import { migration as tmdbMetadata } from './migrations/0015_tmdb_metadata'
import { migration as localMedia } from './migrations/0016_local_media'
import { migration as fileMatchVisibility } from './migrations/0017_file_match_visibility'
import { migration as playbackPosition } from './migrations/0018_playback_position'
import { migration as playbackDefaults } from './migrations/0019_playback_defaults'
import { migration as locationReadModel } from './migrations/0020_location_read_model'
import { migration as tagValueIndexes } from './migrations/0021_tag_value_indexes'
import { migration as creditPersonIndex } from './migrations/0022_credit_person_index'
import { migration as searchDocumentIds } from './migrations/0023_search_document_ids'
import { migration as searchIndexWithoutOverview } from './migrations/0024_search_index_without_overview'
import { migration as accountPlaybackPreferences } from './migrations/0025_account_playback_preferences'
import { migration as lockManualMatchType } from './migrations/0026_lock_manual_match_type'
import { migration as authTokens } from './migrations/0027_auth_tokens'
import { migration as jellyfinDisplayPreferences } from './migrations/0028_jellyfin_display_preferences'
import { migration as itemGenres } from './migrations/0029_item_genres'
import { migration as personalTags } from './migrations/0030_personal_tags'
import { migration as genreEntityIndex } from './migrations/0031_genre_entity_index'
import { migration as pendingRemoval } from './migrations/0032_pending_removal'
import { migration as tmdbListProjection } from './migrations/0033_tmdb_list_projection'
import type { Migration } from './migrations/types'

export function getUserVersion(db: Database): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number }
  return row.user_version ?? 0
}

function setUserVersion(db: Database, version: number): void {
  db.exec(`PRAGMA user_version = ${version}`)
}

const MIGRATIONS: Migration[] = [
  renameRuntimeToTmdbRuntime,
  addMediaItemsAndLocations,
  addMediaItemsFts,
  retargetItemStateForeignKeys,
  addItemTags,
  dropLegacyItemsFts,
  dropLegacyItemsTable,
  addItemMetadata,
  canonicalProviderEntities,
  selectedLocationPriority,
  accountLocationVisibility,
  dropEntityClassification,
  indexedLocationSelection,
  locationIdentityIndex,
  tmdbMetadata,
  localMedia,
  fileMatchVisibility,
  playbackPosition,
  playbackDefaults,
  locationReadModel,
  tagValueIndexes,
  creditPersonIndex,
  searchDocumentIds,
  searchIndexWithoutOverview,
  accountPlaybackPreferences,
  lockManualMatchType,
  authTokens,
  jellyfinDisplayPreferences,
  itemGenres,
  personalTags,
  genreEntityIndex,
  pendingRemoval,
  tmdbListProjection
]

export const DATABASE_MIGRATIONS = [...MIGRATIONS].sort((a, b) => a.version - b.version)
export const LATEST_SCHEMA_VERSION = DATABASE_MIGRATIONS[DATABASE_MIGRATIONS.length - 1]?.version ?? 0

export function getPendingMigrations(db: Database): Migration[] {
  const currentVersion = getUserVersion(db)
  return DATABASE_MIGRATIONS.filter((migration) => migration.version > currentVersion)
}

export function runMigrations(db: Database): void {
  const currentVersion = getUserVersion(db)
  const pending = getPendingMigrations(db)

  if (pending.length === 0) {
    console.log(`[Database] Schema version ${currentVersion}; no migrations pending.`)
    return
  }

  console.log(
    `[Database] Migrating schema from version ${currentVersion} to ${LATEST_SCHEMA_VERSION} (${pending.length} pending).`
  )

  const migrate = db.transaction(() => {
    for (const migration of pending) {
      console.log(`[Database] Applying migration ${migration.version}: ${migration.name}`)
      migration.up(db)
      setUserVersion(db, migration.version)
    }
  })

  try {
    migrate()
    console.log(`[Database] Schema migration complete. Current version: ${LATEST_SCHEMA_VERSION}.`)
  } catch (error) {
    console.error('[Database] Schema migration failed:', error)
    throw error
  }
}
