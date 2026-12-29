// @ts-nocheck
import http from 'http'
import url from 'url'
import openid from 'openid-client'
import express from 'express'
import cookieParser from 'cookie-parser'
import bodyParser from 'body-parser'
import {setTimeout as sleep} from 'node:timers/promises'
import logger from '../../util/logger.js'
import * as jwtutil from '../../util/jwtutil.js'
import _ from 'lodash'
import rateLimitConfig from '../ratelimit/index.js'
const log = logger.createLogger('auth-openid')

async function discover(identifierUrl, attempts = 3) {
    try {
        return await openid.Issuer.discover(identifierUrl)
    }
    catch (err) {
        if (attempts <= 1 || !/outgoing request timed out/.test(err.message)) {
            throw err
        }
        await sleep(500)
        log.info('Retrying connect to openid-client')
        return discover(identifierUrl, attempts - 1)
    }
}

export function createApp(options, issuer) {
    const app = express()
    const callbackPath = '/auth/openid/callback'
    const redirectUri = _.trimEnd(options.appUrl, '/') + callbackPath

    const client = new issuer.Client({
        client_id: options.openid.clientId,
        client_secret: options.openid.clientSecret,
        redirect_uris: [redirectUri],
        response_types: ['code']
    })

    app.use(function(req, res, next) {
        res.setHeader('X-devicehub-unit', 'auth-openid')
        next()
    })
    app.use(rateLimitConfig)
    app.use(cookieParser())
    app.use(bodyParser.urlencoded({extended: false}))
    app.set('strict routing', true)
    app.set('case sensitive routing', true)

    async function callbackHandler(req, res) {
        log.setLocalIdentifier(req.ip)
        const nonce = req.cookies['openid-nonce']
        if (!nonce) {
            log.error('Auth failed! Missed nonce')
            return res.status(400).send('Missed openid-nonce')
        }
        res.clearCookie('openid-nonce', {httpOnly: true, sameSite: 'none', secure: true})
        try {
            const params = client.callbackParams(req)
            const tokenSet = await client.callback(redirectUri, params, {nonce})
            const claims = tokenSet.claims()
            const token = jwtutil.encode({
                payload: {
                    email: claims.email,
                    name: claims.username || claims.name
                },
                secret: options.secret
            })
            log.info('Authenticated "%s"', claims.email)
            res.redirect(url.format({
                pathname: '/',
                query: {jwt: token}
            }))
        }
        catch (err) {
            log.error('OpenID callback failed: %s', err.name)
            res.status(401).send('OpenID authentication failed')
        }
    }
    app.post(callbackPath, callbackHandler)
    app.get(callbackPath, callbackHandler)
    app.get('/auth/contact', function(req, res) {
        res.status(200)
            .json({
                success: true,
                contactUrl: options.supportUrl
            })
    })
    app.get('/auth/docs', function(req, res) {
        res.status(200)
            .json({
                success: true,
                docsUrl: options.docsUrl
            })
    })
    app.get('/auth/*', (req, res) => {
        const nonce = openid.generators.nonce()
        // store the nonce in your framework's session mechanism, if it is a cookie based solution
        // it should be httpOnly (not readable by javascript) and encrypted.
        const url = client.authorizationUrl({
            scope: 'openid ' + options.openid.scopes,
            response_mode: 'form_post',
            nonce
        })
        res.cookie('openid-nonce', nonce, {
            httpOnly: true,
            sameSite: 'none',
            secure: true
        })
        res.redirect(url)
    })
    return app
}

export default async function(options) {
    log.info('Connecting to openid-client')
    const issuer = await discover(options.openid.identifierUrl)
    http.createServer(createApp(options, issuer)).listen(options.port)
    log.info('Listening on port %s', options.port)
}
