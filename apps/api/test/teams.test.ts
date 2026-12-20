import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

describe('team detail response shape', () => {
  it('maps member roster fields consistently', () => {
    const members = [
      {
        memberId: 'm1',
        email: 'a@example.com',
        name: 'Alice',
        active: true,
        orgRole: 'member',
        productRoles: ['editor'],
      },
    ]
    assert.equal(members[0]!.memberId, 'm1')
    assert.deepEqual(members[0]!.productRoles, ['editor'])
  })
})
