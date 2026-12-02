import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
export function createCliEnvironment(source) {
    const env = { ...source };
    delete env.COUNCIL_EXECUTOR_TOKEN;
    if (env.COUNCIL_CLI_HOME) {
        env.HOME = env.COUNCIL_CLI_HOME;
        env.CODEX_HOME = join(env.HOME, '.codex');
        mkdirSync(env.HOME, { recursive: true });
        mkdirSync(env.CODEX_HOME, { recursive: true });
    }
    const bundle = env.COUNCIL_CA_BUNDLE;
    if (bundle && existsSync(bundle)) {
        env.SSL_CERT_FILE = bundle;
        env.SSL_CERT_DIR = dirname(bundle);
        env.NODE_EXTRA_CA_CERTS = bundle;
        env.CURL_CA_BUNDLE = bundle;
        env.REQUESTS_CA_BUNDLE = bundle;
    }
    return env;
}
