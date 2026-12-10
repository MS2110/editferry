// One control per app cohort. The host can deliver a flag change while a request is in flight.
export class SyncRollout {
  #policy = null
  #readPolicy
  #listeners = new Set()

  constructor({ readPolicy, cached }) {
    if (typeof readPolicy !== 'function') throw new Error('Provide an online rollout check.')
    this.#readPolicy = readPolicy
    if (cached != null) this.update(cached)
  }

  get policy() {
    return this.#policy
  }

  update(policy) {
    if (typeof policy?.enabled !== 'boolean' || !Number.isSafeInteger(policy.revision) || policy.revision < 1)
      throw new Error('Invalid rollout settings.')
    if (this.#policy && policy.revision <= this.#policy.revision) {
      if (policy.revision === this.#policy.revision && policy.enabled !== this.#policy.enabled)
        throw new Error('Change the rollout revision when changing its setting.')
      return
    }
    this.#policy = Object.freeze({ enabled: policy.enabled, revision: policy.revision })
    for (const listener of this.#listeners) listener()
  }

  onChange(listener) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async refresh() {
    try {
      this.update(await this.#readPolicy())
      return this.#policy
    } catch {
      throw new Error('Could not check the rollout setting.')
    }
  }
}

export function assertEnabled(rollout, policy) {
  if (rollout && (!policy?.enabled || policy !== rollout.policy))
    throw new Error('Sync settings changed or editing is paused. Check again online.')
}

export function editingState(rollout, verifiedRevision) {
  if (!rollout) return 'enabled'
  if (!rollout.policy?.enabled) return 'paused'
  return rollout.policy.revision === verifiedRevision ? 'enabled' : 'check-required'
}
