import { describe, expect, it } from 'vitest'
import { groupByOwner } from './ownerGroups'

const item = (name: string, owner_id: string | null) => ({ name, owner_id })

describe('groupByOwner', () => {
  const items = [item('a1', 'sam'), item('a2', 'alex'), item('a3', 'sam'), item('pot', null), item('a4', 'alex')]

  it('puts the signed-in person first, then the other members, keeping each one\'s own order', () => {
    const groups = groupByOwner(items, ['sam', 'alex'], 'alex')
    expect(groups.map((g) => g.ownerId)).toEqual(['alex', 'sam'])
    expect(groups[0].items.map((i) => i.name)).toEqual(['a2', 'a4'])
    expect(groups[1].items.map((i) => i.name)).toEqual(['a1', 'a3'])
  })

  it('leaves the common pot out, and members with nothing out', () => {
    const groups = groupByOwner([item('pot', null), item('x', 'sam')], ['alex', 'sam'], 'alex')
    expect(groups.map((g) => g.ownerId)).toEqual(['sam'])
    expect(groupByOwner([item('pot', null)], ['alex'], 'alex')).toEqual([])
  })

  it('still shows an owner who is no longer a member, last', () => {
    const groups = groupByOwner([item('x', 'gone'), item('y', 'alex')], ['alex', 'sam'], 'alex')
    expect(groups.map((g) => g.ownerId)).toEqual(['alex', 'gone'])
  })
})
