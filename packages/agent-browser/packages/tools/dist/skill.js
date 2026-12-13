import { readFileSync } from 'node:fs';
const SKILL_URL = new URL('../../../skills/agent-browser/SKILL.md', import.meta.url);
function parseSkillMarkdown(markdown) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(markdown);
    if (match === null)
        throw new Error('Agent Browser skill must contain YAML frontmatter');
    const rawDescription = /^description:\s*(.+)$/mu.exec(match[1])?.[1]?.trim();
    if (rawDescription === undefined || rawDescription.length === 0)
        throw new Error('Agent Browser skill requires a description');
    const description = rawDescription.replace(/^(['"])(.*)\1$/u, '$2');
    return { description, content: match[2].trim() };
}
/** Register the canonical packaged skill without duplicating its body in code. */
export function registerAgentBrowserSkill(ctx) {
    const skills = ctx.get('skills');
    if (skills === undefined)
        return;
    const { description, content } = parseSkillMarkdown(readFileSync(SKILL_URL, 'utf8'));
    ctx.effect(() => skills.register({
        name: 'agent-browser',
        description,
        content,
        source: 'runtime',
        invocation: { modelInvocable: true, userInvocable: true },
    }), 'agent-browser: skill registration');
}
//# sourceMappingURL=skill.js.map