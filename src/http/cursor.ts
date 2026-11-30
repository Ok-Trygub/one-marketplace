import { BadRequestException } from '@nestjs/common'

export const DEFAULT_PAGE_SIZE = 20

export type Page<T> = {
    items: T[]
    nextCursor: string | null
}

export const encodeCursor = (id: string): string => Buffer.from(JSON.stringify({ id })).toString('base64url')

export const decodeCursor = (cursor: string | undefined): string | undefined => {
    if (cursor === undefined) {
        return undefined
    }

    try {
        const { id } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { id?: unknown }

        if (typeof id === 'string' && /^\d+$/.test(id)) {
            return id
        }
    } catch {
        throw new BadRequestException('cursor is not a token returned by this endpoint')
    }

    throw new BadRequestException('cursor is not a token returned by this endpoint')
}

export const toPage = <T extends { id: string }>(rows: T[], limit: number): Page<T> => {
    const items = rows.slice(0, limit)

    return { items, nextCursor: rows.length > limit ? encodeCursor(items[items.length - 1].id) : null }
}
