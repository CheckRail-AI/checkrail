let forceStub = process.env.AI_PROVIDER === 'stub'

/** Tests: route runNouls to the TypeSafe stub (also AI_PROVIDER=stub). */
export function setForceStubProvider(enabled: boolean): void {
  forceStub = enabled
}

export function isStubProviderForced(): boolean {
  return forceStub || process.env.AI_PROVIDER === 'stub'
}
