import { describe, expect, it } from 'vitest'
import { NO_MISSION, TAG_GROUP_ORDER, TAG_LIBRARY, missionLabel, tagLibraryEntry } from '../tagLibrary'

describe('tagLibrary', () => {
  it('flags requiresDevelopLoop per tag', () => {
    const on = TAG_LIBRARY.filter((e) => e.requiresDevelopLoop).map((e) => e.tag).sort()
    expect(on).toEqual(['art', 'bug', 'feature'])
    for (const t of ['discussion', 'build', 'project-home-builder', 'portfolio'] as const) {
      expect(tagLibraryEntry(t).requiresDevelopLoop).toBe(false)
    }
  })
  it('exports NO_MISSION', () => {
    expect(NO_MISSION.label).toBe('None')
    expect(NO_MISSION.description).toBe('No mission — your goal is sent as written, with no task framing.')
  })
  it('missionLabel handles tag, null and undefined', () => {
    expect(missionLabel('bug')).toBe(tagLibraryEntry('bug').label)
    expect(missionLabel(null)).toBe('None')
    expect(missionLabel(undefined)).toBe('None')
  })
  it("labels the art mission '3D Art'", () => {
    expect(tagLibraryEntry('art').label).toBe('3D Art')
    expect(missionLabel('art')).toBe('3D Art')
  })
  it('routes the look of art to a mission loop, on craft notes or forma-artist', () => {
    const art = tagLibraryEntry('art')
    expect(art.developsVia).toContain('forma-artist')
    expect(art.developsVia).toContain('mission loop')
    expect(art.developsVia).toContain("craft: ['game-3d-assets']")
    expect(art.developsVia).toContain('agentType forma-artist plus the mission field, no craft entry')
    expect(`${art.description} ${art.developsVia}`).not.toContain('blender-artist')
    expect(`${art.description} ${art.developsVia}`).not.toMatch(/mission(?! loop| field)/)
    expect(art.description).not.toContain('whose source of truth is a .blend file')
  })
  it('calls the Project Home and art roles missions, not agents or personas', () => {
    for (const t of ['project-home-builder', 'art'] as const) {
      const { description, developsVia } = tagLibraryEntry(t)
      expect(`${description} ${developsVia}`).toContain('mission')
      expect(`${description} ${developsVia}`).not.toMatch(/persona|\bagent\b/)
    }
  })
  it('keeps 7 tags', () => {
    expect(TAG_GROUP_ORDER).toHaveLength(7)
  })
})
