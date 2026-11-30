import {
    Body,
    Controller,
    Get,
    Headers,
    HttpCode,
    NotFoundException,
    Param,
    Post,
    Query,
    Res,
    ServiceUnavailableException,
    UseGuards,
} from '@nestjs/common'
import type { Response } from 'express'
import { ProductsRepository } from '../repositories/products.repository'
import { ProductCardBusyError, ProductCardService } from '../services/product-card.service'
import type { ProductCard } from '../services/product-card.service'
import { IdempotencyService } from '../services/idempotency.service'
import { RateLimitGuard } from '../http/rate-limit.guard'
import { AuthGuard } from '../auth/auth.guard'
import { Roles } from '../auth/roles.decorator'
import { RolesGuard } from '../auth/roles.guard'
import type { Product } from '../entities/product.entity'
import { DEFAULT_PAGE_SIZE, decodeCursor, toPage } from '../http/cursor'

export type ProductResponse = {
    id: string
    name: string
    price_cents: number
    stock: number
}

export type CreateProductBody = {
    name: string
    price_cents: number
    description?: string
    stock?: number
}

export const toProductResponse = (product: Product): ProductResponse => ({
    id: product.id,
    name: product.name,
    price_cents: product.price,
    stock: product.stock,
})

const isId = (value: string): boolean => /^\d+$/.test(value)

@Controller('products')
export class ProductsController {
    constructor(
        private readonly products: ProductsRepository,
        private readonly productCards: ProductCardService,
        private readonly idempotency: IdempotencyService,
    ) {}

    @Get()
    async list(
        @Query('limit') limit?: string,
        @Query('cursor') cursor?: string,
    ): Promise<{ items: ProductResponse[]; next_cursor: string | null }> {
        const size = limit ? Number(limit) : DEFAULT_PAGE_SIZE
        const page = toPage(await this.products.findPage(size + 1, decodeCursor(cursor)), size)

        return { items: page.items.map(toProductResponse), next_cursor: page.nextCursor }
    }

    @Get(':id')
    @UseGuards(RateLimitGuard)
    async getById(
        @Param('id') id: string,
        @Res({ passthrough: true }) response: Response,
    ): Promise<ProductCard> {
        const card = isId(id)
            ? await this.productCards.get(id).catch((error: unknown) => {
                  if (!(error instanceof ProductCardBusyError)) {
                      throw error
                  }

                  response.set('Retry-After', '1')

                  throw new ServiceUnavailableException(error.message)
              })
            : null

        if (!card) {
            throw new NotFoundException(`Product '${id}' was not found`)
        }

        return card
    }

    @Post()
    @HttpCode(201)
    @UseGuards(AuthGuard, RolesGuard)
    @Roles('seller', 'admin')
    async create(
        @Headers('idempotency-key') idempotencyKey: string,
        @Body() body: CreateProductBody,
        @Res({ passthrough: true }) response: Response,
    ): Promise<ProductResponse> {
        const result = await this.idempotency.run('products.create', idempotencyKey, body, async (manager) =>
            toProductResponse(
                await this.products.create(
                    {
                        name: body.name,
                        description: body.description ?? '',
                        price: body.price_cents,
                        stock: body.stock ?? 0,
                    },
                    manager,
                ),
            ),
        )

        if (result.replay) {
            response.set('Idempotency-Replay', 'true')
        }

        return result.response
    }
}