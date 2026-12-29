interface Path {
    id: Buffer
    keys: Set<string>
    missing?: Set<string>
}

export interface Route {
    path: Path
    token: Buffer
}

// The same processor may acquire a key twice. Match both the process and
// the binding on withdrawal and cleanup of failed sends.
export class RouteTable {
    private paths = new Map<string, Path>()
    private routes = new Map<string, Route>()

    get size() { return this.routes.size }
    has(key: string) { return this.routes.has(key) }
    get(key: string) { return this.routes.get(key) }

    hello(id: Buffer) {
        const path = this.paths.get(id.toString('hex'))
        if (path) path.missing = new Set(path.keys)
    }

    synchronized(id: Buffer) {
        const path = this.paths.get(id.toString('hex'))
        if (!path?.missing) return
        for (const key of path.missing) this.withdraw(id, key, this.get(key)!.token)
        path.missing = undefined
    }

    announce(id: Buffer, key: string, restore: boolean, token: Buffer) {
        if (!token.length || !key) return
        const name = id.toString('hex')
        const previous = this.routes.get(key)
        if (previous?.path.id.equals(id)) {
            previous.path.missing?.delete(key)
            if (!token.equals(previous.token)) this.routes.set(key, {path: previous.path, token})
            return
        }
        if (previous && restore) return
        if (previous) this.withdraw(previous.path.id, key, previous.token)
        let path = this.paths.get(name)
        if (!path) {
            path = {id, keys: new Set()}
            this.paths.set(name, path)
        }
        this.routes.set(key, {path, token})
        path.keys.add(key)
        return previous
    }

    withdraw(id: Buffer, key: string, token: Buffer) {
        const route = this.get(key)
        if (!route?.path.id.equals(id) || !route.token.equals(token)) return false
        const {path} = route
        this.routes.delete(key)
        path.keys.delete(key)
        path.missing?.delete(key)
        if (!path.keys.size) this.paths.delete(id.toString('hex'))
        return true
    }

    close() {
        this.paths.clear()
        this.routes.clear()
    }
}
