/**
 * Owns Virtual Folder domain logic and manual operations.
 *   - resolveEffectiveFilter — recursively inherits parent filters for scope:parent
 *   - getVirtualChildren     — read-side entry point for resolving virtual folder contents
 *   - getCoveredFileIds      — the files any item covers, for watched state
 *   - createUserVirtualFolder — creates a user-defined virtual folder
 *   - deleteVirtualFolder    — deletes a user-defined virtual folder
 */
import crypto from 'crypto'
import {
  insertVirtualItem,
  deleteItem,
  fetchFileIdsUnder,
} from '../database/repositories/filesystem.repo'
import {
  LibraryItem,
  MediaFolder,
  LibraryFilter,
  LibraryCondition
} from '@shared/types'
import { find, getItemById, type FindOptions } from './repository.service'
import { compileFilter, buildWhereFragment, type CompiledSql } from '../database/query-builder'

// --- Read operations ---

/**
 * Recursively resolves the "effective" filter of a virtual folder by
 * inheriting conditions from its parent if scope.parentId points to another
 * virtual folder.
 */
export function resolveEffectiveFilter(filter: LibraryFilter, visited = new Set<string>()): LibraryFilter {
  const parentId = filter.scope?.parentId
  if (!parentId || parentId === 'root' || filter.scope?.manual) {
    return filter
  }

  // Check if parent is virtual
  const parent = getItemById(parentId)
  if (!parent || parent.type !== 'folder' || !parent.isVirtual || !parent.filter) {
    return filter
  }

  if (visited.has(parentId)) return { scope: { manual: true } }
  visited.add(parentId)
  const effectiveParent = resolveEffectiveFilter(parent.filter, visited)

  let childGroups = filter.conditionGroups ?? (filter.conditions ? [filter.conditions] : [[]])
  if (childGroups.length === 0) childGroups = [[]]

  let parentGroups = effectiveParent.conditionGroups ?? (effectiveParent.conditions ? [effectiveParent.conditions] : [[]])
  if (parentGroups.length === 0) parentGroups = [[]]

  const requiredConditions = [
    ...(effectiveParent.requiredConditions ?? []),
    ...(filter.requiredConditions ?? []),
  ]

  // Optimization: when child has a single group, avoid cross-product expansion.
  // Keep parent's OR-groups intact and AND the child's conditions on top as requiredConditions.
  // (A OR B OR C) AND D  instead of  (A AND D) OR (B AND D) OR (C AND D)
  if (childGroups.length <= 1) {
    const childConditions = childGroups[0] ?? []
    return {
      scope: effectiveParent.scope,
      conditionGroups: parentGroups,
      requiredConditions: [...requiredConditions, ...childConditions],
    }
  }

  // Multiple child groups: fall back to cross-product.
  const mergedGroups: LibraryCondition[][] = []
  for (const pg of parentGroups) {
    for (const cg of childGroups) {
      mergedGroups.push([...pg, ...cg])
    }
  }

  return {
    scope: effectiveParent.scope,
    conditionGroups: mergedGroups,
    ...(requiredConditions.length > 0 && { requiredConditions }),
  }
}

/**
 * Entry point for resolving the contents of a virtual folder (Branch A2).
 * Compiles the effective filter and merges with manually parented virtual children.
 */
/** The items a virtual folder's filter matches, as a condition on the read model `i`. */
export function filterCondition(filter: LibraryFilter): CompiledSql {
  const fragment = buildWhereFragment({
    ...compileFilter(resolveEffectiveFilter(filter)),
    includeHidden: true,
    includeIgnored: true
  })
  return { sql: `(${fragment.conditions.join(' AND ')})`, params: fragment.params, tables: fragment.tables }
}

export async function getVirtualChildren(
  item: MediaFolder,
  options: FindOptions
): Promise<LibraryItem[]> {
  const filter = item.filter
  if (!filter) return []

  // Merge manually parented virtual children with the results of the filter.
  const fragment = filterCondition(filter)
  const virtualChildrenSql = `(i.parent_id = ? AND i.is_virtual = 1)`

  const combinedSql = `(${fragment.sql} OR ${virtualChildrenSql})`
  const combinedParams = [...fragment.params, item.id]

  return find({
    compiledConditions: {
      sql: combinedSql,
      params: combinedParams,
      tables: fragment.tables
    },
    fields: options.fields,
    orderBy: options.orderBy,
    placement: options.placement,
    limit: options.limit,
    offset: options.offset,
    includeHidden: options.includeHidden,
    includeIgnored: options.includeIgnored,
    userId: options.userId
  })
}

/**
 * IDs of the files an item covers for watched state: a file itself, the files under
 * a folder, and for a virtual folder the files it matches, under the folders it
 * matches, and in its virtual subfolders. Folders it matches count with their
 * physical contents, as when they are marked directly.
 */
export function getCoveredFileIds(item: LibraryItem, userId: string, visited = new Set<string>()): string[] {
  if (item.type === 'file') return [item.id]
  if (!item.isVirtual) return fetchFileIdsUnder([item.id])
  if (visited.has(item.id)) return []
  visited.add(item.id)

  const matches = item.filter ? filterCondition(item.filter) : undefined
  const children = `(i.parent_id = ? AND i.is_virtual = 1)`
  const covered = find({
    compiledConditions: {
      sql: matches ? `(${matches.sql} OR ${children})` : children,
      params: [...(matches?.params ?? []), item.id],
      tables: matches?.tables ?? new Set()
    },
    fields: ['id', 'type', 'isVirtual'],
    userId
  })
  const files = new Set<string>()
  const folders: string[] = []
  for (const match of covered) {
    if (match.type === 'file') files.add(match.id)
    else if (!match.isVirtual) folders.push(match.id)
    else {
      const folder = getItemById(match.id)
      if (folder) for (const id of getCoveredFileIds(folder, userId, visited)) files.add(id)
    }
  }
  for (const id of fetchFileIdsUnder(folders)) files.add(id)
  return [...files]
}

// --- Write operations ---

/**
 * Creates a user-defined virtual folder under the given parent.
 * Returns the new folder's UUID.
 */
export function createUserVirtualFolder(
  parentId: string,
  name: string,
  filter?: LibraryFilter
): string {
  const id = crypto.randomUUID()
  insertVirtualItem({
    id,
    parentId,
    name,
    virtualType: 'user',
    filterJson: filter ? JSON.stringify(filter) : undefined
  })
  return id
}

/**
 * Deletes a user-created virtual folder.
 * folder_settings cascade-delete automatically via FK.
 * Throws if the target item is not a user virtual folder.
 */
export function deleteVirtualFolder(id: string): void {
  const item = getItemById(id)
  if (!item || !item.isVirtual || item.virtualType !== 'user') {
    throw new Error(`deleteVirtualFolder: item ${id} is not a user virtual folder`)
  }
  deleteItem(id)
}
