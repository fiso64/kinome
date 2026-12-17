/**
 * USER REPOSITORY (User Interaction State)
 * Owns the 'user_state' table. Handles watched markers, progress, and dismissals.
 */
import { getDb } from '../client'
import { effectiveMetadataColumn } from '../item-metadata.sql'

/**
 * Updates user state (watched status, etc.)
 */
export function updateUserState(
    itemId: string,
    userId: string,
    state: {
        watched?: boolean
        lastWatchedAt?: number
        continueWatchingDismissed?: boolean
        nextUpDismissed?: boolean
        nextUpEpisodeId?: string | null
    }
): void {
    const db = getDb()
    const current = db.prepare('SELECT * FROM user_state WHERE item_id = ? AND user_id = ?').get(itemId, userId) as any

    const watched = state.watched !== undefined ? (state.watched ? 1 : 0) : current?.watched ?? 0
    const lastWatchedAt = state.lastWatchedAt !== undefined ? state.lastWatchedAt : current?.last_watched_at
    const continueWatchingDismissed =
        state.continueWatchingDismissed !== undefined
            ? state.continueWatchingDismissed
                ? 1
                : 0
            : current?.continue_watching_dismissed ?? 0
    const nextUpDismissed =
        state.nextUpDismissed !== undefined ? (state.nextUpDismissed ? 1 : 0) : current?.next_up_dismissed ?? 0
    const nextUpEpisodeId =
        state.nextUpEpisodeId !== undefined ? state.nextUpEpisodeId : current?.next_up_episode_id

    db.prepare(
        `
    INSERT INTO user_state (
      item_id, user_id, watched, last_watched_at, continue_watching_dismissed, next_up_dismissed, next_up_episode_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(item_id, user_id) DO UPDATE SET
      watched = excluded.watched,
      last_watched_at = excluded.last_watched_at,
      continue_watching_dismissed = excluded.continue_watching_dismissed,
      next_up_dismissed = excluded.next_up_dismissed,
      next_up_episode_id = excluded.next_up_episode_id
  `
    ).run(itemId, userId, watched, lastWatchedAt, continueWatchingDismissed, nextUpDismissed, nextUpEpisodeId)
}

/**
 * Bulk-sets watched state for many items in a single SQL statement.
 * A manual watched or unwatched action also clears saved playback positions.
 */
export function bulkSetWatched(itemIds: string[], userId: string, watched: boolean, lastWatchedAt: number): void {
    if (itemIds.length === 0) return
    getDb().prepare(`
        INSERT INTO user_state (item_id, user_id, watched, last_watched_at)
        SELECT i.id, ?, ?, ? FROM json_each(?) ids JOIN media_items i ON i.id = ids.value
        WHERE true
        ON CONFLICT(item_id, user_id) DO UPDATE SET
          watched = excluded.watched,
          last_watched_at = excluded.last_watched_at,
          playback_position = 0
    `).run(userId, watched ? 1 : 0, lastWatchedAt, JSON.stringify(itemIds))
}

/** How many of the given items the account has watched. */
export function countWatched(itemIds: string[], userId: string): number {
    if (itemIds.length === 0) return 0
    return (getDb().query(`
        SELECT COUNT(*) AS count FROM json_each(?) ids
        JOIN user_state u ON u.item_id = ids.value AND u.user_id = ? AND u.watched = 1
    `).get(JSON.stringify(itemIds), userId) as { count: number }).count
}

/**
 * Fetches user state for a single item.
 */
export function fetchUserState(itemId: string, userId: string): any {
    const db = getDb()
    return db.prepare('SELECT * FROM user_state WHERE item_id = ? AND user_id = ?').get(itemId, userId)
}

/**
 * Fetches user state rows for a batch of items, keyed by item_id.
 */
export function fetchUserStateMap(itemIds: string[], userId: string): Map<string, any> {
    if (itemIds.length === 0) return new Map()
    const db = getDb()
    const placeholders = itemIds.map(() => '?').join(', ')
    const rows = db.prepare(
        `SELECT * FROM user_state WHERE user_id = ? AND item_id IN (${placeholders})`
    ).all(userId, ...itemIds) as any[]
    return new Map(rows.map((r) => [r.item_id, r]))
}

/**
 * Returns all user IDs whose nextUpEpisodeId for a given show points to the specified episode.
 */
export function getUserIdsWithNextUp(showId: string, episodeId: string): string[] {
    const db = getDb()
    const rows = db.prepare(
        'SELECT user_id FROM user_state WHERE item_id = ? AND next_up_episode_id = ?'
    ).all(showId, episodeId) as { user_id: string }[]
    return rows.map((r) => r.user_id)
}

/**
 * Overlays user state onto an array of items in-place.
 * Items with no user state entry remain unchanged (watched/dismissed fields stay undefined).
 */
export function overlayUserState(items: any[], userId: string): void {
    const stateMap = fetchUserStateMap(items.map((i) => i.id), userId)
    for (const item of items) {
        const s = stateMap.get(item.id)
        if (!s) continue
        item.watched = !!s.watched
        item.lastWatched = s.last_watched_at ?? undefined
        item.continueWatchingDismissed = !!s.continue_watching_dismissed
        item.nextUpDismissed = !!s.next_up_dismissed
        item.nextUpEpisodeId = s.next_up_episode_id ?? undefined
    }
}

export function getPlaybackPosition(itemId: string, accountId: string): number {
    const row = getDb().query<{ playback_position: number }, [string, string]>(
        'SELECT playback_position FROM user_state WHERE item_id = ? AND user_id = ?'
    ).get(itemId, accountId)
    return row?.playback_position ?? 0
}

export function savePlaybackPosition(itemId: string, accountId: string, position: number): void {
    getDb().query(
        `INSERT INTO user_state (item_id, user_id, playback_position) VALUES (?, ?, ?)
         ON CONFLICT(item_id, user_id) DO UPDATE SET playback_position = excluded.playback_position
         WHERE playback_position <> excluded.playback_position`
    ).run(itemId, accountId, position)
}

/**
 * Points Next Up at the first unwatched episode after the latest watched one, for
 * every show an account has watched, and clears it for shows it no longer has.
 * Covers all accounts, or one. Watching a show keeps its pointer current; this
 * catches episodes a scan adds, merges, or renumbers, and bulk watched changes.
 */
export function refreshNextUpEpisodes(userId: string | null = null): number {
    return getDb().query(`
        -- A unary + keeps SQLite off the low-selectivity media_kind and physical_kind
        -- indexes, so it walks down from the watched rows and the shows' children.
        WITH watched_shows AS MATERIALIZED (
            SELECT DISTINCT CASE WHEN parent.media_kind = 'tv' THEN parent.id ELSE grandparent.id END AS id
            FROM user_state u
            JOIN media_items ep ON ep.id = u.item_id AND +ep.media_kind = 'episode'
            JOIN media_items parent ON parent.id = ep.parent_item_id
            LEFT JOIN media_items grandparent ON grandparent.id = parent.parent_item_id
            WHERE u.watched = 1 AND ($user IS NULL OR u.user_id = $user)
              AND (parent.media_kind = 'tv' OR grandparent.media_kind = 'tv')
        ),
        -- Episodes of those shows, directly or in a season folder.
        episodes AS MATERIALIZED (
            SELECT ep.id, ep.show_id,
                   COALESCE(${effectiveMetadataColumn('season_number')}, 0) * 10000
                     + COALESCE(${effectiveMetadataColumn('episode_number')}, 0) AS position
            FROM (
                SELECT child.id, child.entity_id, show.id AS show_id
                FROM watched_shows show JOIN media_items child ON child.parent_item_id = show.id
                WHERE +child.physical_kind = 'file' AND +child.media_kind = 'episode'
                UNION ALL
                SELECT child.id, child.entity_id, show.id
                FROM watched_shows show
                JOIN media_items season ON season.parent_item_id = show.id AND +season.physical_kind = 'folder'
                JOIN media_items child ON child.parent_item_id = season.id
                WHERE +child.physical_kind = 'file' AND +child.media_kind = 'episode'
            ) ep
            LEFT JOIN media_item_metadata m ON m.item_id = ep.id
            LEFT JOIN media_entities e ON e.id = ep.entity_id
        ),
        progress AS MATERIALIZED (
            SELECT e.show_id, u.user_id, MAX(e.position) AS position
            FROM episodes e JOIN user_state u ON u.item_id = e.id AND u.watched = 1
            WHERE $user IS NULL OR u.user_id = $user
            GROUP BY e.show_id, u.user_id
        ),
        pointers AS (
            SELECT show_id, user_id FROM progress
            UNION
            SELECT item_id, user_id FROM user_state
            WHERE next_up_episode_id IS NOT NULL AND ($user IS NULL OR user_id = $user)
        ),
        upcoming AS (
            SELECT p.show_id, p.user_id, e.id,
                   ROW_NUMBER() OVER (PARTITION BY p.show_id, p.user_id ORDER BY e.position, e.id) AS rank
            FROM progress p
            JOIN episodes e ON e.show_id = p.show_id AND e.position > p.position
            LEFT JOIN user_state u ON u.item_id = e.id AND u.user_id = p.user_id
            WHERE COALESCE(u.watched, 0) = 0
        )
        INSERT INTO user_state (item_id, user_id, next_up_episode_id)
        SELECT s.show_id, s.user_id, n.id
        FROM pointers s LEFT JOIN upcoming n ON n.show_id = s.show_id AND n.user_id = s.user_id AND n.rank = 1
        WHERE true
        ON CONFLICT(item_id, user_id) DO UPDATE SET next_up_episode_id = excluded.next_up_episode_id
        WHERE next_up_episode_id IS NOT excluded.next_up_episode_id
    `).run({ $user: userId }).changes
}
