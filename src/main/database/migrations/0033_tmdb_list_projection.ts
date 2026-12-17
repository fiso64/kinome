import { EFFECTIVE_METADATA, EFFECTIVE_METADATA_VIEW_SQL } from '../item-metadata.sql'
import { tableExists } from './sqlite-helpers'
import type { Migration } from './types'

export const migration: Migration = {
  version: 33,
  name: 'project TMDB list fields as arrays',
  up(db) {
    if (!tableExists(db, 'media_entities')) return
    db.exec(`DROP VIEW IF EXISTS ${EFFECTIVE_METADATA}`)
    db.exec(EFFECTIVE_METADATA_VIEW_SQL(true))
  }
}
