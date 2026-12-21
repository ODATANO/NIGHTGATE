import { describe, it, expect } from 'vitest';
import { redactUrlCredentials } from '../../srv/utils/redact-url';

describe('redactUrlCredentials', () => {
    it('keeps scheme, host and port only: a token can sit in the user part, the path or the query', () => {
        expect(redactUrlCredentials('wss://user:pass@rpc.example.com/path')).toBe('wss://rpc.example.com');
        expect(redactUrlCredentials('https://indexer.example.com/api?apikey=secret123')).toBe('https://indexer.example.com');
        expect(redactUrlCredentials('wss://rpc.example.com:8443/ws/secret-token')).toBe('wss://rpc.example.com:8443');
    });

    it('leaves a URL without path, query and user part as it is', () => {
        expect(redactUrlCredentials('ws://localhost:9944')).toBe('ws://localhost:9944');
        expect(redactUrlCredentials('wss://rpc.preprod.midnight.network/')).toBe('wss://rpc.preprod.midnight.network');
    });

    it('passes through non-URL strings and maps empty input to the empty string', () => {
        expect(redactUrlCredentials('not a url')).toBe('not a url');
        expect(redactUrlCredentials('')).toBe('');
        expect(redactUrlCredentials(undefined)).toBe('');
        expect(redactUrlCredentials(null)).toBe('');
    });
});
