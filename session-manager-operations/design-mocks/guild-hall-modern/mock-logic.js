
class Component extends DCLogic {
renderVals() {
const work = { status: 'Working', chipFg: '#1F6A40', chipBg: '#E5F2EA', dot: '#2E7D4F', step: '[latest step from session]', action: 'Open' };
const ag = (role, slot, cloak, shade, trim, extra) => Object.assign({ role, slot, cloak, shade, trim }, work, extra || {});
const rooms = [
{ name: 'Self', color: '#B4532F', agents: [ag('bilko-outreach', 1, '#C2457A', '#8E2E58', '#F3C64B'), ag('validator', 2, '#C99A2E', '#8F6A17', '#4A7BC0')] },
{ name: 'session-manager', color: '#2D6CB0', agents: [ag('architect', 3, '#3F8F4A', '#28652F', '#E7D9A8'), ag('plan-reviewer', 4, '#D07A2A', '#9A5518', '#3B3631')] },
{ name: 'burrow', color: '#2E7D4F', agents: [ag('dev-lead', 5, '#2F8C86', '#1E625E', '#F0E3C0'), ag('validator', 6, '#C99A2E', '#8F6A17', '#4A7BC0')] },
{ name: 'Other projects', color: '#7C766C', agents: [ag('unknown', 7, '#8A847A', '#5E5950', '#BDB6AA', { status: 'Unassigned', chipFg: '#6E4706', chipBg: '#FDF3E3', dot: '#C98A1E', step: 'Not linked to a known project', action: 'Assign to project' })] }
];
rooms.forEach(r => { r.count = r.agents.length; });
return { accent: this.props.accent ?? '#B4532F', rooms };
}
}
