// Keep a worker on one DEALER pipe. A DEALER connected to several ROUTERs
// would round-robin heartbeats, registrations and replies between them.
export function processorEndpoint(endpoints: string[], key: string) {
    if (!endpoints.length) throw new Error('Missing processor endpoint')
    if (endpoints.length === 1) return endpoints[0]
    let hash = 2166136261
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619)
    return endpoints[(hash >>> 0) % endpoints.length]
}
