import { FLAG_UNRETAINED_MISSING_ITEMS_SQL, MEDIA_ITEMS_READ_MODEL_SQL } from '../media-read-model.sql'
import { tableExists } from './sqlite-helpers'
import type { Migration } from './types'

export const migration: Migration = {
  version: 32,
  name: 'hide and expire missing items without user edits',
  up(db) {
    if (!tableExists(db, 'media_items')) return
    db.exec('DROP VIEW IF EXISTS media_items_read')
    db.exec(MEDIA_ITEMS_READ_MODEL_SQL)
    if (['media_item_metadata', 'item_tags', 'account_item_tags'].every((table) => tableExists(db, table))) {
      db.exec(FLAG_UNRETAINED_MISSING_ITEMS_SQL)
    }
  }
}
