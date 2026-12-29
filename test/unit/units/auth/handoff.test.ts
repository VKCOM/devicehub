import {generateKeyPairSync} from 'node:crypto'
import {createServer, type RequestListener, type Server} from 'node:http'
import type {AddressInfo} from 'node:net'
import {once} from 'node:events'
import {afterEach, expect, it} from 'vitest'
import openid from 'openid-client'
import * as jws from 'jws'
import {createApp as oauthApp} from '../../../../lib/units/auth/oauth2/index.js'
import {createApp as openidApp} from '../../../../lib/units/auth/openid.js'
import {decode} from '../../../../lib/util/jwtutil.js'

const servers: Server[] = []
const appUrl = 'https://site.test/'
const secret = 'shared-test-secret'
const email = 'test@site.test'
const headers = {'X-Forwarded-Proto': 'https'}
const redirect = 'manual'

async function listen(handler: RequestListener) {
    const server = createServer(handler).listen(0, '127.0.0.1')
    servers.push(server)
    await once(server, 'listening')
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

afterEach(async() => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
    })))
})

function expectLogin(response: Response) {
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location')!, appUrl)
    expect(location.origin).toBe('https://site.test')
    expect(decode(location.searchParams.get('jwt'), secret)).toMatchObject({email})
}

it('validates OAuth state on another instance and refuses an unrelated callback', async() => {
    let exchanges = 0
    const idp = await listen((req, res) => {
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/token') {
            exchanges++
            res.end(JSON.stringify({access_token: 'test-token', token_type: 'Bearer'}))
        }
        else res.end(JSON.stringify({email}))
    })
    const options = {secret, appUrl, oauth: {
        authorizationURL: idp + '/authorize', tokenURL: idp + '/token', userinfoURL: idp + '/userinfo',
        clientID: 'test', clientSecret: 'test', callbackURL: appUrl + 'auth/oauth/callback', state: true
    }}
    const a = await listen(oauthApp(options))
    const b = await listen(oauthApp(options))
    const start = await fetch(a + '/auth/oauth/', {headers, redirect})
    expect(start.status).toBe(302)
    const params = new URL(start.headers.get('location')!).searchParams
    expect(params.get('redirect_uri')).toBe(options.oauth.callbackURL)
    expect(params.get('state')).toBeTruthy()
    const cookies = start.headers.getSetCookie()
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/; secure/i)
    const cookie = cookies.map(value => value.split(';')[0]).join('; ')
    const callback = (state: string) => fetch(b + '/auth/oauth/callback?code=abc&state=' + encodeURIComponent(state),
        {headers: {...headers, cookie}, redirect})
    expect((await callback('wrong')).headers.get('location')).toBe('/auth/oauth/')
    expect(exchanges).toBe(0)
    expectLogin(await callback(params.get('state')!))
    expect(exchanges).toBe(1)
})

it('accepts an OpenID form_post on another instance and handles a nonce mismatch', async() => {
    const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048})
    let nonce: string
    const idp = await listen((req, res) => {
        res.setHeader('Content-Type', 'application/json')
        if (req.url === '/keys') {
            res.end(JSON.stringify({keys: [{...publicKey.export({format: 'jwk'}), kid: 'test'}]}))
            return
        }
        const now = Math.floor(Date.now() / 1000)
        const token = jws.sign({header: {alg: 'RS256', kid: 'test'}, privateKey,
            payload: {iss: idp, sub: 'user', aud: 'test', exp: now + 120, iat: now, nonce, email}})
        res.end(JSON.stringify({access_token: 'test', token_type: 'Bearer', id_token: token}))
    })
    const create = () => openidApp({secret, appUrl, openid: {clientId: 'test', clientSecret: 'test', scopes: 'email'}},
        new openid.Issuer({issuer: idp, authorization_endpoint: idp + '/authorize', token_endpoint: idp + '/token',
            jwks_uri: idp + '/keys'}))
    const a = await listen(create())
    const b = await listen(create())
    const start = await fetch(a + '/auth/openid/', {headers, redirect})
    const params = new URL(start.headers.get('location')!).searchParams
    expect(params.get('redirect_uri')).toBe(appUrl + 'auth/openid/callback')
    expect(params.get('response_mode')).toBe('form_post')
    nonce = params.get('nonce')!
    const cookie = start.headers.getSetCookie()[0].split(';')[0]
    expect(cookie).toBe('openid-nonce=' + nonce)
    const callback = (cookie: string) => fetch(b + '/auth/openid/callback', {
        method: 'POST', headers: {...headers, cookie}, body: new URLSearchParams({code: 'abc'}), redirect
    })
    expect((await callback('openid-nonce=wrong')).status).toBe(401)
    expectLogin(await callback(cookie))
})
