import { ROOT_CONTEXT, SpanKind, context, propagation, trace } from '@opentelemetry/api'

const tracer = trace.getTracer('marketplace-messaging')

export type TraceCarrier = Record<string, string>

export const currentTraceParent = (): string | null => {
    const carrier: TraceCarrier = {}

    propagation.inject(context.active(), carrier)

    return carrier.traceparent ?? null
}

export const injectTrace = (): TraceCarrier => {
    const carrier: TraceCarrier = {}

    propagation.inject(context.active(), carrier)

    return carrier
}

export const withRemoteSpan = <T>(
    name: string,
    kind: SpanKind,
    carrier: Record<string, unknown> | undefined,
    work: () => Promise<T>,
): Promise<T> => {
    const traceparent = carrier?.traceparent
    const parent = typeof traceparent === 'string' ? propagation.extract(ROOT_CONTEXT, { traceparent }) : ROOT_CONTEXT

    return context.with(parent, () =>
        tracer.startActiveSpan(name, { kind }, async (span) => {
            try {
                return await work()
            } finally {
                span.end()
            }
        }),
    )
}
