/** Stands in for a compiled vault artifact and is loaded like one. Only `ledger(state)` is modeled: plain objects keyed by lowercase hex.
 *  The maps are `attestations`, `content_anchors`, `claims`, `disclosures`, `document_bindings` and `document_owners`. */
function hex(bytes) {
    return Buffer.from(bytes).toString('hex');
}

function mapView(obj = {}) {
    return {
        member(key) {
            return Object.prototype.hasOwnProperty.call(obj, hex(key));
        },
        lookup(key) {
            return obj[hex(key)];
        },
        [Symbol.iterator]() {
            return Object.entries(obj).map(([k, v]) => [Buffer.from(k, 'hex'), v])[Symbol.iterator]();
        }
    };
}

export function ledger(state) {
    return {
        attestations: mapView(state.attestations),
        content_anchors: mapView(state.content_anchors),
        claims: mapView(state.claims),
        disclosures: mapView(state.disclosures),
        document_bindings: mapView(state.document_bindings),
        document_owners: mapView(state.document_owners)
    };
}
