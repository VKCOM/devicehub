import api from '../../units/api/index.js'
export const command = 'api'
export const describe = 'Start an API unit.'
export const builder = function(yargs) {
    return yargs
        .env('DH')
        .option('background-jobs', {
            describe: 'Run the booking scheduler and device release worker.',
            type: 'boolean',
            default: true
        })
        .option('connect-proxy', {
            alias: 'c',
            describe: 'Proxy ROUTER endpoint(s) to connect to.',
            array: true,
            demand: true
        })
        .option('port', {
            alias: 'p',
            describe: 'The port to bind to.',
            type: 'number',
            default: process.env.PORT || 7106
        })
        .option('secret', {
            alias: 's',
            describe: 'The secret to use for auth JSON Web Tokens. Anyone who ' +
            'knows this token can freely enter the system if they want, so keep ' +
            'it safe.',
            type: 'string',
            default: process.env.SECRET,
            demand: true
        })
        .option('ssid', {
            alias: 'i',
            describe: 'The name of the session ID cookie.',
            type: 'string',
            default: process.env.SSID || 'ssid'
        })
        .option('storage-url', {
            alias: 'r',
            describe: 'The URL to the storage unit.',
            type: 'string'
        })
        .epilog('Each option can be be overwritten with an environment variable ' +
        'by converting the option to uppercase, replacing dashes with ' +
        'underscores and prefixing it with `STF_API_` (e.g. ' +
        '`STF_API_PORT`).')
}
export const handler = function(argv) {
    return api({
        port: argv.port,
        backgroundJobs: argv.backgroundJobs,
        ssid: argv.ssid,
        secret: argv.secret,
        storageUrl: argv.storageUrl,
        endpoints: {
            proxy: argv.connectProxy
        }
    })
}
