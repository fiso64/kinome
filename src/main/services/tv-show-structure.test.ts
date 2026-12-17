/**
 * TV Show Structure Sync - Regression Test
 * 
 * Verifies that Virtual Season Folders do not interfere with the
 * scanning of new physical episodes in a "flat" TV show.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { createServiceTestContext, type ServiceTestContext } from '../database/test-helpers'
import { upsertMetadata } from '../database/repositories/metadata.repo'
import { syncTvShowStructure } from './tv-show.service'
import { assignManualIdentity, clearItemMetadata } from './metadata.service'
import { find, getDiscoveryItemsForPhase2, getItemById } from './repository.service'
import { applyTvShowData } from './metadata-processing.service'
import { updateIfChangedAndBroadcast } from './item-update.service'
import { buildSortOrder } from './navigation.service'
import { getFolderWatchedState, markAsUnwatched, markAsWatched } from './library.service'
import { createUserVirtualFolder } from './virtualFolders.service'
import * as retriever from './retriever.service'
import { bulkSetWatched, fetchUserState, refreshNextUpEpisodes } from '../database/repositories/user.repo'
import type { MediaFolder, MediaFile, Settings } from '@shared/types'

let ctx: ServiceTestContext

beforeEach(() => {
    ctx = createServiceTestContext()
})

afterEach(() => {
    ctx.cleanup()
})

describe('syncTvShowStructure (Flat Shows)', () => {
    it('processes loose episodes even when a virtual season folder exists', async () => {
        // Seed a flat TV show (no physical season folders) with one existing virtual season
        ctx.seedEntities([
            { id: 'e-invincible', tmdbId: 95557, mediaType: 'tv', title: 'Invincible' },
            { id: 'e-ep-4', mediaType: 'episode', seasonNumber: 4, episodeNumber: 4 },
            { id: 'e-vs-4', mediaType: 'season', seasonNumber: 4 }
        ])
        
        ctx.seedItems([
            { id: 'root', parentId: null, type: 'folder' },
            // The show folder
            { id: 'show-inv', parentId: 'root', type: 'folder', entityId: 'e-invincible', name: 'Invincible' },
            // An existing episode from a previous scan
            { id: 'ep-4', parentId: 'show-inv', type: 'file', name: 'Invincible.2021.S04E04.mkv', entityId: 'e-ep-4' },
            // The virtual season folder created by the previous scan
            { id: 'vs-4', parentId: 'show-inv', type: 'folder', name: 'Season 4', isVirtual: 1, entityId: 'e-vs-4' },
            
            // The NEW episode added by the user
            { id: 'ep-5', parentId: 'show-inv', type: 'file', name: 'Invincible.2021.S04E05.mkv' }
        ])

        const show = getItemById('show-inv') as MediaFolder
        
        // Trigger structure sync (simulating Phase 2 of a rescan)
        const changes = await syncTvShowStructure(show)
        
        // It should have identified the new episode and assigned it season 4, episode 5
        expect(changes.length).toBeGreaterThan(0)
        
        const updatedEp = getItemById('ep-5') as MediaFile
        expect(updatedEp.mediaType).toBe('episode')
        expect(updatedEp.seasonNumber).toBe(4)
        expect(updatedEp.episodeNumber).toBe(5)
    })

    it('does not assign season or episode metadata when processTvChildren is disabled', async () => {
        ctx.seedEntities([
            { id: 'e-disabled', tmdbId: 101, mediaType: 'tv', title: 'Disabled Show' }
        ])

        ctx.seedItems([
            { id: 'root', parentId: null, type: 'folder' },
            { id: 'show-disabled', parentId: 'root', type: 'folder', entityId: 'e-disabled', name: 'Disabled Show' },
            { id: 's1', parentId: 'show-disabled', type: 'folder', name: 'Season 01' },
            { id: 'ep-1', parentId: 's1', type: 'file', name: 'Disabled.Show.S01E01.mkv' },
            { id: 'ep-2', parentId: 'show-disabled', type: 'file', name: 'Disabled.Show.S02E01.mkv' }
        ])
        ctx.seedFolderSettings([
            {
                itemId: 'show-disabled',
                folderSettings: {
                    processTvChildren: false
                }
            }
        ])

        const show = getItemById('show-disabled') as MediaFolder
        const changes = await syncTvShowStructure(show)

        expect(changes).toHaveLength(0)

        const season = getItemById('s1') as MediaFolder
        expect(season.mediaType).toBeUndefined()
        expect(season.seasonNumber).toBe(null)

        const ep1 = getItemById('ep-1') as MediaFile
        expect(ep1.mediaType).toBeUndefined()
        expect(ep1.seasonNumber).toBe(null)
        expect(ep1.episodeNumber).toBe(null)

        const ep2 = getItemById('ep-2') as MediaFile
        expect(ep2.mediaType).toBeUndefined()
        expect(ep2.seasonNumber).toBe(null)
        expect(ep2.episodeNumber).toBe(null)
    })
})

describe('syncTvShowStructure (Mixed Shows)', () => {
    it('processes both physical season folders and loose episodes in the root', async () => {
        ctx.seedEntities([
            { id: 'e-mixed', tmdbId: 101, mediaType: 'tv', title: 'Mixed Show' }
        ])

        ctx.seedItems([
            { id: 'root', parentId: null, type: 'folder' },
            { id: 'show-mix', parentId: 'root', type: 'folder', entityId: 'e-mixed', name: 'Mixed Show' },

            // Physical Season 1 Folder + Episode inside
            { id: 's1', parentId: 'show-mix', type: 'folder', name: 'Season 1' },
            { id: 'ep-1', parentId: 's1', type: 'file', name: 'Show.S01E01.mkv' },

            // Loose Episode in the root (lazy user)
            { id: 'ep-2', parentId: 'show-mix', type: 'file', name: 'Show.S02E01.mkv' }
        ])

        const show = getItemById('show-mix') as MediaFolder
        
        // Before the fix, ep-2 would be completely ignored because 'Season 1' exists
        const changes = await syncTvShowStructure(show)

        expect(changes.length).toBeGreaterThan(0)

        // Ep 1 processed via physical folder
        const ep1 = getItemById('ep-1') as MediaFile
        expect(ep1.seasonNumber).toBe(1)
        expect(ep1.episodeNumber).toBe(1)

        // Ep 2 processed via loose file root scan
        const ep2 = getItemById('ep-2') as MediaFile
        expect(ep2.seasonNumber).toBe(2)
        expect(ep2.episodeNumber).toBe(1)
    })

    it('does not assign Season 1 to unrelated sibling folders when explicit Season XX folders exist', async () => {
        ctx.seedEntities([
            { id: 'e-jojo-like', tmdbId: 45790, mediaType: 'tv', title: 'Parted Adventure' }
        ])

        ctx.seedItems([
            { id: 'root', parentId: null, type: 'folder' },
            { id: 'show-parted', parentId: 'root', type: 'folder', entityId: 'e-jojo-like', name: 'Parted Adventure' },

            // Intentionally first, like the reported OVA folder. This name is not in the
            // special-folder ignore list, so the assertion only depends on explicit season matching.
            { id: 'side-stories', parentId: 'show-parted', type: 'folder', name: 'Side Stories' },
            { id: 'side-ep', parentId: 'side-stories', type: 'file', name: '01. The Side Chapter (2000).mkv' },

            { id: 's3', parentId: 'show-parted', type: 'folder', name: 'Season 03 (Part 04) - Diamond is Unbreakable' },
            { id: 's3-ep', parentId: 's3', type: 'file', name: 'Parted Adventure (2012) S03E01.mkv' },

            { id: 's4', parentId: 'show-parted', type: 'folder', name: 'Season 04 (Part 05) - Golden Wind' },
            { id: 's4-ep', parentId: 's4', type: 'file', name: 'Parted Adventure (2012) S04E01.mkv' },

            { id: 's2', parentId: 'show-parted', type: 'folder', name: 'Season 02 (Part 03) - Stardust Crusaders' },
            { id: 's2-ep', parentId: 's2', type: 'file', name: 'Parted Adventure (2012) S02E01.mkv' },

            { id: 's5', parentId: 'show-parted', type: 'folder', name: 'Season 05 (Part 06) - Stone Ocean' },
            { id: 's5-ep', parentId: 's5', type: 'file', name: 'Parted Adventure (2012) S05E01.mkv' },

            { id: 's1', parentId: 'show-parted', type: 'folder', name: 'Season 01 (Part 01+02) Phantom Blood & Battle Tendency' },
            { id: 's1-ep', parentId: 's1', type: 'file', name: 'Parted Adventure (2012) S01E01.mkv' }
        ])

        const show = getItemById('show-parted') as MediaFolder
        await syncTvShowStructure(show)

        const sideStories = getItemById('side-stories') as MediaFolder
        expect(sideStories.mediaType).toBeUndefined()
        expect(sideStories.seasonNumber).toBe(null)

        const sideEpisode = getItemById('side-ep') as MediaFile
        expect(sideEpisode.mediaType).toBeUndefined()
        expect(sideEpisode.seasonNumber).toBe(null)
        expect(sideEpisode.episodeNumber).toBe(null)

        for (const [id, seasonNumber] of [
            ['s1', 1],
            ['s2', 2],
            ['s3', 3],
            ['s4', 4],
            ['s5', 5]
        ] as const) {
            const season = getItemById(id) as MediaFolder
            expect(season.mediaType).toBe('season')
            expect(season.seasonNumber).toBe(seasonNumber)
        }
    })

    it('uses explicit season folders and repairs stale OVA season metadata', async () => {
        ctx.seedEntities([
            { id: 'e-jojo', tmdbId: 45790, mediaType: 'tv', title: "JoJo's Bizarre Adventure" },
            // Simulates metadata left behind by an earlier bad scan.
            { id: 'e-ova', mediaType: 'season', seasonNumber: 1, title: 'Season 1' },
            { id: 'e-s1', mediaType: 'season', seasonNumber: 4, title: 'Wrong Season' }
        ])

        ctx.seedItems([
            { id: 'root', parentId: null, type: 'folder' },
            { id: 'show-jojo', parentId: 'root', type: 'folder', entityId: 'e-jojo', name: "JoJo's Bizarre Adventure" },

            { id: 'ova', parentId: 'show-jojo', type: 'folder', entityId: 'e-ova', name: 'OVA' },
            { id: 'ova-ep', parentId: 'ova', type: 'file', name: '01. The Evil Spirit (2000).mkv' },

            { id: 's1', parentId: 'show-jojo', type: 'folder', entityId: 'e-s1', name: 'Season 01 (Part 01+02) Phantom Blood & Battle Tendency' },
            { id: 's1-ep', parentId: 's1', type: 'file', name: "JoJo's Bizarre Adventure (2012) S01E01.mkv" },

            { id: 's2', parentId: 'show-jojo', type: 'folder', name: 'Season 02 (Part 03) - Stardust Crusaders' },
            { id: 's2-ep', parentId: 's2', type: 'file', name: "JoJo's Bizarre Adventure (2012) S02E01.mkv" }
        ])

        const show = getItemById('show-jojo') as MediaFolder
        await syncTvShowStructure(show)

        const ova = getItemById('ova') as MediaFolder
        expect(ova.mediaType).toBe(null)
        expect(ova.seasonNumber).toBe(null)
        expect(ova.title).toBe(null)

        const ovaEp = getItemById('ova-ep') as MediaFile
        expect(ovaEp.mediaType).toBeUndefined()
        expect(ovaEp.seasonNumber).toBe(null)
        expect(ovaEp.episodeNumber).toBe(null)

        const season1 = getItemById('s1') as MediaFolder
        expect(season1.mediaType).toBe('season')
        expect(season1.seasonNumber).toBe(1)

        const ep1 = getItemById('s1-ep') as MediaFile
        expect(ep1.seasonNumber).toBe(1)
        expect(ep1.episodeNumber).toBe(1)

        const season2 = getItemById('s2') as MediaFolder
        expect(season2.mediaType).toBe('season')
        expect(season2.seasonNumber).toBe(2)

        const ep2 = getItemById('s2-ep') as MediaFile
        expect(ep2.seasonNumber).toBe(2)
        expect(ep2.episodeNumber).toBe(1)
    })
})

describe('TV release structure', () => {
    it('keeps duplicate claims local, processes mixed spellings, and does no work on a second sync', async () => {
        ctx.seedEntities([{ id: 'e-release', tmdbId: 12, mediaType: 'tv', title: 'Release Show' }])
        ctx.seedItems([
            { id: 'show', name: 'Release.Show.2021.S01-S03.COMPLETE.1080p', type: 'folder', entityId: 'e-release' },
            { id: 's2', parentId: 'show', name: 'Season_02', type: 'folder' },
            { id: 'alternate', parentId: 'show', name: 'Release.Show.S02E01-E08.2160p', type: 'folder' },
            { id: 's3', parentId: 'show', name: 'Third.Season_03', type: 'folder' },
            { id: 'pack', parentId: 'show', name: 'Release.Show.S01-S03.COMPLETE', type: 'folder' },
            { id: 'e7', parentId: 's2', name: 'Release.Show.S02E07.1080p.mkv' },
            { id: 'e7-alt', parentId: 's2', name: 'Release.Show.S02E07.[4x3].480p.mkv' },
            { id: 'e8', parentId: 's2', name: 'Episode 8 - Title.mkv' },
            { id: 'e9', parentId: 'alternate', name: 'Release.Show.2x09.mkv' },
            { id: 'loose', parentId: 'show', name: 'Release.Show.S03_E11.mkv' },
            { id: 'sample', parentId: 's2', name: 'Sample.1080p.mkv' },
            { id: 'range', parentId: 's2', name: 'Release.Show.S02E12-S02E14.mkv' },
        ])

        const show = getItemById('show') as MediaFolder
        await syncTvShowStructure(show)
        const seasonIds = ['s2', 'alternate', 's3', 'pack']
        expect(seasonIds.map((id) => getItemById(id)?.seasonNumber)).toEqual([2, 2, 3, null])
        const episodeIds = ['e7', 'e7-alt', 'e8', 'e9', 'loose', 'sample', 'range']
        expect(episodeIds.map((id) => {
            const item = getItemById(id) as MediaFile
            return [item.id, item.seasonNumber, item.episodeNumber]
        })).toEqual([
            ['e7', 2, 7], ['e7-alt', 2, 7], ['e8', 2, 8], ['e9', 2, 9], ['loose', 3, 11],
            ['sample', null, null], ['range', 2, 12]
        ])
        expect(await syncTvShowStructure(show)).toEqual([])
    })

    it('applies the overwrite rules for manual matches, parent rematches, and clearing', async () => {
        ctx.seedEntities([{ id: 'e-show', tmdbId: 12, mediaType: 'tv' }])
        ctx.seedItems([
            { id: 'show', type: 'folder', entityId: 'e-show', name: 'Show' },
            { id: 'season', parentId: 'show', type: 'folder', name: 'Season 1' },
            { id: 'matched', parentId: 'season', name: 'Show.S01E01.mkv' },
            { id: 'edited', parentId: 'season', name: 'Show.S01E02.mkv' }
        ])
        const sync = (scopedToId?: string) =>
            syncTvShowStructure(getItemById('show') as MediaFolder, 'smart', 'smart', scopedToId ? { scopedToId } : {})
        await sync()

        // A manual match locks the whole identity, and a scan leaves it alone.
        await assignManualIdentity('matched', { id: 99 }, 'movie')
        await sync()
        expect(getItemById('matched')).toMatchObject({ mediaType: 'movie', tmdbId: 99, lockedFields: ['tmdbId', 'mediaType'] })

        // Applying the same season match again keeps a child's edit and the child with its own identity.
        await assignManualIdentity('season', { id: 500, season_number: 1 }, 'season')
        await sync('season')
        upsertMetadata('edited', { ...getItemById('edited'), title: 'My title', lockedFields: ['title'] })
        await assignManualIdentity('season', { id: 500, season_number: 1 }, 'season')
        await sync('season')
        expect(getItemById('edited')).toMatchObject({ mediaType: 'episode', episodeNumber: 2, title: 'My title' })
        expect(getItemById('matched')).toMatchObject({ mediaType: 'movie', tmdbId: 99 })

        // A different season drops the edit, which described the old episode. The matched file still stands.
        await assignManualIdentity('season', { id: 501, season_number: 2 }, 'season')
        await sync('season')
        expect(getItemById('season')).toMatchObject({ seasonNumber: 2, lockedFields: ['tmdbId', 'mediaType', 'seasonNumber'] })
        const edited = getItemById('edited') as MediaFile
        expect(edited).toMatchObject({ mediaType: 'episode', seasonNumber: 2, episodeNumber: 2 })
        expect([edited.title ?? null, edited.lockedFields ?? []]).toEqual([null, []])
        expect(getItemById('matched')).toMatchObject({ mediaType: 'movie', tmdbId: 99 })

        // Clearing the file hands it back, and it returns as a clean episode.
        await clearItemMetadata('matched')
        await sync('season')
        const episode = getItemById('matched') as MediaFile
        expect(episode).toMatchObject({ mediaType: 'episode', seasonNumber: 2, episodeNumber: 1 })
        expect([episode.tmdbId ?? null, episode.lockedFields ?? []]).toEqual([null, []])
    })

    it('treats S00 and SxxEXX files in a season folder as specials with their own season data', async () => {
        ctx.seedEntities([{ id: 'e-show', tmdbId: 12, mediaType: 'tv' }])
        ctx.seedItems([
            { id: 'show', type: 'folder', entityId: 'e-show', name: 'Black Mirror' },
            { id: 'season', parentId: 'show', type: 'folder', name: 'Season 02' },
            { id: 'regular', parentId: 'season', name: 'Black.Mirror.S02E01.Be.Right.Back.1080p.mkv' },
            { id: 'unnumbered', parentId: 'season', name: 'Black.Mirror.S02EXX.Special.White.Christmas.1080p.WEB-DL.mkv' },
            { id: 'numbered', parentId: 'season', name: '[Name] Show - S00E02 - Title (BD 1080p HEVC Opus).mkv' }
        ])
        const numbers = (): unknown[][] => ['regular', 'unnumbered', 'numbered'].map((id) => {
            const file = getItemById(id) as MediaFile
            return [file.mediaType, file.seasonNumber, file.episodeNumber ?? null]
        })
        const expected: unknown[][] = [['episode', 2, 1], ['episode', 0, null], ['episode', 0, 2]]

        await syncTvShowStructure(getItemById('show') as MediaFolder)
        expect(numbers()).toEqual(expected)
        // A season fixed by a manual match keeps its regular episodes and still leaves specials in season 0.
        upsertMetadata('season', { ...getItemById('season'), lockedFields: ['tmdbId', 'mediaType', 'seasonNumber'] })
        await syncTvShowStructure(getItemById('show') as MediaFolder)
        expect(numbers()).toEqual(expected)

        // Each file takes the details of its own season: the special is never given S02E02's.
        const getSeason = spyOn(retriever, 'getSeasonDetails').mockImplementation(async (_show, season) => ({
            episodes: season === 0
                ? [{ episode_number: 2, name: 'A Special', overview: '', still_path: null }]
                : [1, 2].map((n) => ({ episode_number: n, name: `Regular ${n}`, overview: '', still_path: null }))
        }))
        const log = spyOn(console, 'log').mockImplementation(() => {})
        try {
            const show = getItemById('show') as MediaFolder
            show.tmdbSeasons = [0, 2].map((n) => ({ season_number: n, name: `Season ${n}`, episode_count: 2 })) as MediaFolder['tmdbSeasons']
            const settings = { tmdbApiKey: 'fixture-key' } as Settings
            await updateIfChangedAndBroadcast(await applyTvShowData(show, settings, '', { respectLocks: true }))
            expect(['regular', 'unnumbered', 'numbered'].map((id) => getItemById(id)?.title ?? null))
                .toEqual(['Regular 1', null, 'A Special'])
        } finally {
            log.mockRestore()
            getSeason.mockRestore()
        }

        // Specials follow the numbered episodes.
        expect(find({ where: { parentId: 'season' }, orderBy: buildSortOrder('season') }).map(({ id }) => id))
            .toEqual(['regular', 'unnumbered', 'numbered'])
    })

    it('matches a file to a chosen episode: locks its place, takes that episode\'s details, and survives scans', async () => {
        ctx.seedEntities([{ id: 'e-show', tmdbId: 12, mediaType: 'tv' }])
        ctx.seedItems([
            { id: 'show', type: 'folder', entityId: 'e-show', name: 'Black Mirror' },
            { id: 'season', parentId: 'show', type: 'folder', name: 'Season 02' },
            { id: 'special', parentId: 'season', name: 'Black.Mirror.S02EXX.Special.White.Christmas.mkv' },
            { id: 'wrong', parentId: 'season', name: 'Black.Mirror.S02E01.mkv' }
        ])
        await syncTvShowStructure(getItemById('show') as MediaFolder)

        // The unnumbered special becomes Specials episode 1, and a misnumbered file becomes episode 3.
        expect(await assignManualIdentity('special', { season_number: 0, episode_number: 1 }, 'episode')).not.toBeNull()
        expect(await assignManualIdentity('wrong', { season_number: 2, episode_number: 3 }, 'episode')).not.toBeNull()
        // A folder cannot be an episode, and a match needs both numbers.
        expect(await assignManualIdentity('season', { season_number: 2, episode_number: 1 }, 'episode')).toBeNull()
        expect(await assignManualIdentity('wrong', { season_number: 2 }, 'episode')).toBeNull()

        await syncTvShowStructure(getItemById('show') as MediaFolder)
        const locks = ['mediaType', 'seasonNumber', 'episodeNumber']
        expect(getItemById('special')).toMatchObject({ mediaType: 'episode', seasonNumber: 0, episodeNumber: 1, lockedFields: locks })
        expect(getItemById('wrong')).toMatchObject({ mediaType: 'episode', seasonNumber: 2, episodeNumber: 3, lockedFields: locks })

        const getSeason = spyOn(retriever, 'getSeasonDetails').mockImplementation(async (_show, season) => ({
            episodes: [1, 2, 3].map((n) => ({ episode_number: n, name: `S${season} episode ${n}`, overview: '', still_path: null }))
        }))
        const log = spyOn(console, 'log').mockImplementation(() => {})
        try {
            const show = getItemById('show') as MediaFolder
            show.tmdbSeasons = [0, 2].map((n) => ({ season_number: n, name: `Season ${n}`, episode_count: 3 })) as MediaFolder['tmdbSeasons']
            await updateIfChangedAndBroadcast(await applyTvShowData(show, { tmdbApiKey: 'fixture-key' } as Settings, '', { respectLocks: true }))
            expect([getItemById('special')?.title, getItemById('wrong')?.title]).toEqual(['S0 episode 1', 'S2 episode 3'])
        } finally {
            log.mockRestore()
            getSeason.mockRestore()
        }
    })

    it('takes episode details from the TMDB ordering that holds a season the default order lacks', async () => {
        ctx.seedEntities(['show', 'plain', 'gap'].map((id, index) => ({ id: `e-${id}`, tmdbId: 12 + index, mediaType: 'tv' })))
        ctx.seedItems([
            { id: 'show', type: 'folder', entityId: 'e-show', name: 'Show' },
            { id: 's1', parentId: 'show', type: 'folder', name: 'Season 1' },
            { id: 's1e1', parentId: 's1', name: 'Show.S01E01.mkv' },
            { id: 's1e2', parentId: 's1', name: 'Show.S01E02.mkv' },
            { id: 's2', parentId: 'show', type: 'folder', name: 'Season 2' },
            { id: 's2e1', parentId: 's2', name: 'Show.S02E01.mkv' },
            { id: 's0e1', parentId: 's1', name: 'Show.S00E01.mkv' },
            { id: 'plain', type: 'folder', entityId: 'e-plain', name: 'Plain' },
            { id: 'p1', parentId: 'plain', type: 'folder', name: 'Season 1' },
            { id: 'p1e1', parentId: 'p1', name: 'Plain.S01E01.mkv' },
            { id: 'gap', type: 'folder', entityId: 'e-gap', name: 'Gap' },
            { id: 'g5', parentId: 'gap', type: 'folder', name: 'Season 5' },
            { id: 'g5e1', parentId: 'g5', name: 'Gap.S05E01.mkv' }
        ])
        const shows = ['show', 'plain', 'gap']
        for (const id of shows) await syncTvShowStructure(getItemById(id) as MediaFolder)
        const discovered = () => getDiscoveryItemsForPhase2(shows).map(({ item }) => item.id).sort()
        expect(discovered()).toEqual(['gap', 'plain', 'show'])

        // TMDB files the second season under the first; its episode groups split it again.
        const episode = (season: number, n: number) =>
            ({ season_number: season, episode_number: n, name: `Default S${season}E${n}`, overview: '', still_path: null })
        const grouped = (name: string, seasons: number[][]) => ({
            name, groups: seasons.map((numbers, order) => ({
                name: `${name} ${order + 1}`, order: order + 1,
                episodes: numbers.map((n, index) => ({ ...episode(1, n), name: `${name} E${n}`, order: index }))
            }))
        })
        const groups = {
            cours: grouped('Cours', [[1], [2, 3]]),
            broadcast: grouped('Broadcast', [[1, 2], [3]]),
            seasons: grouped('Seasons', [[1, 2], [3]])
        }
        const mocks = [
            spyOn(retriever, 'getSeasonDetails').mockImplementation(async (_show, season) =>
                ({ episodes: season === 0 ? [episode(0, 1)] : [1, 2, 3].map((n) => episode(1, n)) })),
            spyOn(retriever, 'getEpisodeGroups').mockImplementation(async () => [
                { id: 'cours', name: 'Cours', type: 7 }, { id: 'broadcast', name: 'Broadcast', type: 7 },
                { id: 'seasons', name: 'Seasons', type: 6 }
            ]),
            spyOn(retriever, 'getEpisodeGroup').mockImplementation(async (id) => groups[id as keyof typeof groups]),
            spyOn(console, 'log').mockImplementation(() => {})
        ]
        try {
            const settings = { tmdbApiKey: 'fixture-key' } as Settings
            for (const id of shows) {
                const show = getItemById(id) as MediaFolder
                show.tmdbSeasons = [{ season_number: 0, name: 'Specials', episode_count: 1 },
                    { season_number: 1, name: 'Season 1', episode_count: 3 }] as MediaFolder['tmdbSeasons']
                await updateIfChangedAndBroadcast(await applyTvShowData(show, settings, '', { respectLocks: true }))
            }
            // The production ordering wins over another that also fits; specials keep the default episodes.
            expect(['s1e1', 's1e2', 's2e1', 's0e1', 'p1e1'].map((id) => getItemById(id)?.title))
                .toEqual(['Seasons E1', 'Seasons E2', 'Seasons E3', 'Default S0E1', 'Default S1E1'])
            expect(getItemById('s2')?.title).toBe('Seasons 2')
            // Only shows with a season TMDB's default order lacks look for orderings. A season
            // no ordering holds counts as attempted, so no show is fetched again on the next scan.
            expect(mocks[1]).toHaveBeenCalledTimes(2)
            expect(discovered()).toEqual([])
        } finally {
            for (const mock of mocks) mock.mockRestore()
        }
    })

    it('marks virtual seasons and user virtual folders watched through the episodes they cover', async () => {
        ctx.seedEntities([{ id: 'e-flat', tmdbId: 12, mediaType: 'tv' }, { id: 'e-other', tmdbId: 13, mediaType: 'tv' }])
        ctx.seedItems([
            { id: 'lists', type: 'folder', name: 'Lists' },
            { id: 'flat', type: 'folder', entityId: 'e-flat', name: 'Flat' },
            ...['S01E01', 'S01E02', 'S02E01'].map((code) => ({ id: `flat-${code}`, parentId: 'flat', name: `Flat.${code}.mkv` })),
            { id: 'other', type: 'folder', entityId: 'e-other', name: 'Other' },
            { id: 'other-s1', parentId: 'other', type: 'folder', name: 'Season 1' },
            ...['S01E01', 'S01E02'].map((code) => ({ id: `other-${code}`, parentId: 'other-s1', name: `Other.${code}.mkv` }))
        ])
        for (const id of ['flat', 'other']) await syncTvShowStructure(getItemById(id) as MediaFolder)
        const seasonOne = find({ where: { parentId: 'flat' } }).find((child) => child.isVirtual && child.seasonNumber === 1)!
        const watched = () => ['flat-S01E01', 'flat-S01E02', 'flat-S02E01', 'other-S01E01', 'other-S01E02']
            .map((id) => Boolean(fetchUserState(id, 'user')?.watched))
        const nextUp = () => ['flat', 'other'].map((id) => fetchUserState(id, 'user')?.next_up_episode_id ?? null)
        const log = spyOn(console, 'log').mockImplementation(() => {})
        try {
            await markAsWatched(seasonOne.id, 'user')
            expect(watched()).toEqual([true, true, false, false, false])
            expect(await getFolderWatchedState(seasonOne.id, 'user')).toBe('fully')
            expect(await getFolderWatchedState('flat', 'user')).toBe('partially')
            expect(nextUp()).toEqual(['flat-S02E01', null])

            // A user virtual folder spans shows; each show's Next Up follows.
            const pilots = createUserVirtualFolder('lists', 'Pilots', {
                conditions: [{ field: 'mediaType', op: 'eq', value: 'episode' }, { field: 'episodeNumber', op: 'eq', value: 1 }]
            })
            await markAsWatched(pilots, 'user')
            expect(watched()).toEqual([true, true, true, true, false])
            expect(nextUp()).toEqual([null, 'other-S01E02'])

            await markAsUnwatched(seasonOne.id, 'user')
            expect(watched()).toEqual([false, false, true, true, false])
            expect(await getFolderWatchedState(seasonOne.id, 'user')).toBe('unwatched')
        } finally {
            log.mockRestore()
        }
    })

    it('points Next Up at episodes a scan adds after the latest watched one', async () => {
        ctx.seedEntities([{ id: 'e-show', tmdbId: 12, mediaType: 'tv' }])
        ctx.seedItems([
            { id: 'show', type: 'folder', entityId: 'e-show', name: 'Show' },
            { id: 's1', parentId: 'show', type: 'folder', name: 'Season 1' },
            { id: 's1e1', parentId: 's1', name: 'Show.S01E01.mkv' },
            { id: 's1e2', parentId: 's1', name: 'Show.S01E02.mkv' }
        ])
        await syncTvShowStructure(getItemById('show') as MediaFolder)
        bulkSetWatched(['s1e1', 's1e2'], 'finished', true, 1)
        bulkSetWatched(['s1e1'], 'midway', true, 1)
        expect(refreshNextUpEpisodes()).toBe(2)
        expect(fetchUserState('show', 'finished')?.next_up_episode_id ?? null).toBeNull()

        ctx.seedItems([
            { id: 's2', parentId: 'show', type: 'folder', name: 'Season 2' },
            { id: 's2e1', parentId: 's2', name: 'Show.S02E01.mkv' }
        ])
        await syncTvShowStructure(getItemById('show') as MediaFolder)
        expect(refreshNextUpEpisodes()).toBe(1)
        expect(['finished', 'midway', 'unwatched'].map((user) => fetchUserState('show', user)?.next_up_episode_id ?? null))
            .toEqual(['s2e1', 's1e2', null])
        expect(refreshNextUpEpisodes()).toBe(0)
    })

    it('numbers dash-numbered files in a season folder up to the season size, when known', async () => {
        ctx.seedEntities([{ id: 'e-show', tmdbId: 12, mediaType: 'tv' }, { id: 'e-sized', tmdbId: 13, mediaType: 'tv' }])
        for (const show of ['show', 'sized']) {
            ctx.seedItems([
                { id: show, type: 'folder', entityId: `e-${show}`, name: 'Show' },
                { id: `${show}-films`, parentId: show, type: 'folder', name: 'Films' },
                ...[1, 2, 3].map((n) => ({ id: `${show}-${n}`, parentId: `${show}-films`, name: `[Group] Some Film - 0${n} [1080p].mkv` }))
            ])
            upsertMetadata(`${show}-films`, { mediaType: 'season', seasonNumber: 2, lockedFields: ['mediaType', 'seasonNumber'] })
        }
        const numbers = (show: string) => [1, 2, 3].map((n) => (getItemById(`${show}-${n}`) as MediaFile).episodeNumber ?? null)

        await syncTvShowStructure(getItemById('show') as MediaFolder)
        expect(numbers('show')).toEqual([1, 2, 3])

        const sized = getItemById('sized') as MediaFolder
        sized.tmdbSeasons = [{ season_number: 2, episode_count: 2 }] as MediaFolder['tmdbSeasons']
        await syncTvShowStructure(sized)
        expect(numbers('sized')).toEqual([1, 2, null])
    })

    it('keeps a manually assigned specials folder and honors its locked season', async () => {
        ctx.seedEntities([{ id: 'e-show', tmdbId: 12, mediaType: 'tv' }])
        ctx.seedItems([
            { id: 'show', type: 'folder', entityId: 'e-show', name: 'Show' },
            { id: 'specials', parentId: 'show', type: 'folder', name: 'Specials' },
            { id: 'special', parentId: 'specials', name: 'Show.S01E08.mkv' },
            { id: 'loose', parentId: 'show', name: 'Show.S01E01.mkv' }
        ])
        upsertMetadata('specials', { mediaType: 'season', seasonNumber: 0, lockedFields: ['seasonNumber'] })
        await syncTvShowStructure(getItemById('show') as MediaFolder)
        expect(getItemById('specials')).toMatchObject({ mediaType: 'season', seasonNumber: 0 })
        expect(getItemById('special')).toMatchObject({ mediaType: 'episode', seasonNumber: 0, episodeNumber: 8 })
        expect(getItemById('loose')).toMatchObject({ mediaType: 'episode', seasonNumber: 1, episodeNumber: 1 })
    })
})
