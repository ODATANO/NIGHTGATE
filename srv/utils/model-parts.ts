// The parts of a linked CAP model that cds-types does not declare, such as the parameters and the answer of an operation.
import type cds from '@sap/cds';

/** An element, a parameter or the answer of an operation. */
export interface ModelField {
    type?: string;
    key?: boolean;
    notNull?: boolean;
    length?: number;
    scale?: number;
    items?: ModelField;
    elements?: Record<string, ModelField>;
    _target?: ModelEntity;
    [annotation: `@${string}`]: unknown;
}

export interface ModelOperation {
    kind?: string;
    params?: Record<string, ModelField>;
    returns?: ModelField;
    [annotation: `@${string}`]: unknown;
}

export interface ModelEntity {
    elements?: Record<string, ModelField>;
    actions?: Record<string, ModelOperation>;
}

/** The definitions of a linked model, read with the parts above. */
export function modelDefinitions(model: Pick<cds.Service['model'], 'definitions'>): Record<string, (ModelEntity & ModelOperation) | undefined> {
    return model.definitions as unknown as Record<string, (ModelEntity & ModelOperation) | undefined>;
}

/** The unbound actions and functions of a service. */
export function serviceOperations(srv: Pick<cds.Service, 'actions'>): Record<string, ModelOperation> | undefined {
    return srv.actions as unknown as Record<string, ModelOperation> | undefined;
}

/** The entity a request reads or acts on. */
export function requestEntity(req: Pick<cds.Request, 'target'>): ModelEntity | undefined {
    return req.target as unknown as ModelEntity | undefined;
}

/** The operation a request calls: a bound one of its target, else an unbound one of the service. */
export function requestOperation(srv: Pick<cds.Service, 'actions'>, req: Pick<cds.Request, 'target' | 'event'>): ModelOperation | undefined {
    return (requestEntity(req)?.actions ?? serviceOperations(srv))?.[req.event];
}
