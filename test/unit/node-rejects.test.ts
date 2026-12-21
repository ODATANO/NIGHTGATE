// The node-reject rules the wallet worker, the main thread, the crawler and the client package share.

import { describe, it, expect } from 'vitest';
import { NODE_TRANSPORT_RE, NO_REPLY_RE, isPreMempoolText, ledgerErrorCode, nodeAnswerText } from '../../srv/utils/node-rejects';

describe('NODE_TRANSPORT_RE', () => {
    it.each([
        'disconnected from ws://node:9944: 1006:: Abnormal Closure', 'WebSocket is not connected', 'WebSocket is not open: readyState 3',
        'WebSocket was closed before the connection was established', 'WebSocket closed before connection established to ws://node',
        'Not connected to Midnight Node', 'Connection closed', 'Disconnecting', 'read ECONNRESET', 'connect ECONNREFUSED 127.0.0.1:9944',
        'getaddrinfo ENOTFOUND node', 'connect EHOSTUNREACH', 'write EPIPE', 'socket hang up', 'Unable to connect'
    ])('reads %j as a lost connection', (message) => {
        expect(NODE_TRANSPORT_RE.test(message)).toBe(true);
    });

    it('leaves a timeout and a refusal of the node to the other rules', () => {
        expect(NODE_TRANSPORT_RE.test('request timeout')).toBe(false);
        expect(NO_REPLY_RE.test('request timeout')).toBe(true);
        expect(NODE_TRANSPORT_RE.test('1010: Invalid Transaction')).toBe(false);
        expect(NODE_TRANSPORT_RE.test('submitExtrinsic: nodeUrl is required (the node WebSocket RPC)')).toBe(false);
    });
});

describe('isPreMempoolText', () => {
    it.each([
        ['1010: Invalid Transaction: Custom error: 170', true], ['1014: Priority is too low', true], ['1016 Immediately Dropped', true],
        ['1013: Transaction Already Imported', false], ['some 21014 lookalike', false]
    ])('%j -> %s', (text, expected) => {
        expect(isPreMempoolText(text)).toBe(expected);
    });
});

describe('nodeAnswerText', () => {
    it.each(['1010:: Missing Extension', '1013:: Try Again Later', '1014:: Bad Gateway', '1016:: Unknown'])(
        'a lost connection with close code %j names no refusal of the node', (close) => {
            const text = nodeAnswerText(`disconnected from wss://node.example:443/ws: ${close}`);
            expect(isPreMempoolText(text)).toBe(false);
            expect(NODE_TRANSPORT_RE.test(text)).toBe(true);
        });

    it('removes a port in a URL and a source position, and keeps the answer of the node', () => {
        expect(isPreMempoolText(nodeAnswerText('failed at ws://10.0.0.1:1014: wallet.js:1010:27'))).toBe(false);
        expect(nodeAnswerText('1010: Invalid Transaction: Custom error: 170')).toBe('1010: Invalid Transaction: Custom error: 170');
    });
});

describe('ledgerErrorCode', () => {
    it('reads the ledger error of a 1010 refusal and nothing else', () => {
        expect(ledgerErrorCode('1010: Invalid Transaction: Custom error: 104')).toBe('104');
        expect(ledgerErrorCode('Custom error 196')).toBe('196');
        expect(ledgerErrorCode('1010: Invalid Transaction')).toBeNull();
    });
});
