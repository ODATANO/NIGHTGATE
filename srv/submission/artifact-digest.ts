// Digest of a compiled contract build and checks of its prover key list.
// Re-exported from `@odatano/contract-kit/node`, which has no dependencies, so the worker thread and the contracts repository compute the same digest.
export {
    computeArtifactGenerationDigest,
    effectiveModuleFormat,
    runtimeNodeModulesDir,
    proverKeyManifestProblems
} from '@odatano/contract-kit/node';
