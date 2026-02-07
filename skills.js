/**
 * skills.js -- Skill/Plugin System
 * Loads .md skill files from skills/ directory.
 * Progressive disclosure: metadata always available, full body injected on trigger match.
 */

const fs = require("fs");
const path = require("path");

const SKILLS_DIR = path.join(__dirname, "skills");

// --- Frontmatter Parser ---

function parseFrontmatter(content) {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!match) return { meta: {}, body: content };

  const yamlBlock = match[1];
  const body = match[2].trim();
  const meta = {};

  for (const line of yamlBlock.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    meta[key] = value;
  }

  return { meta, body };
}

// --- Skill Loading ---

let loadedSkills = null;

function loadSkills() {
  if (loadedSkills) return loadedSkills;

  if (!fs.existsSync(SKILLS_DIR)) {
    loadedSkills = [];
    return loadedSkills;
  }

  const files = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md"));
  const skills = [];

  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(SKILLS_DIR, file), "utf-8");
      const { meta, body } = parseFrontmatter(content);

      skills.push({
        file,
        name: meta.name || file.replace(/\.md$/, ""),
        description: meta.description || "",
        triggers: (meta.triggers || "")
          .split(",")
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean),
        body,
      });
    } catch (err) {
      console.error(`[skills] Failed to load ${file}:`, err.message);
    }
  }

  loadedSkills = skills;
  console.log(`[skills] Loaded ${skills.length} skills from ${SKILLS_DIR}`);
  return skills;
}

/**
 * Reload skills from disk (call after adding/modifying skill files).
 */
function reloadSkills() {
  loadedSkills = null;
  return loadSkills();
}

/**
 * Get skills relevant to the user's message (by trigger keyword matching).
 * Returns array of skill objects with their full body.
 */
function getRelevantSkills(userMessage, skills) {
  if (!skills || skills.length === 0) return [];

  const msgLower = userMessage.toLowerCase();
  const matched = [];

  for (const skill of skills) {
    const hit = skill.triggers.some((trigger) => msgLower.includes(trigger));
    if (hit) matched.push(skill);
  }

  return matched;
}

/**
 * Build the skills section for the system prompt.
 * @param {string} userMessage - current user message for trigger matching
 * @returns {string} skills section to append to system prompt
 */
function buildSkillsPromptSection(userMessage) {
  const skills = loadSkills();
  if (skills.length === 0) return "";

  let section = "\n\n## Available Skills\n";

  // Always include metadata (lightweight)
  for (const skill of skills) {
    section += `- **${skill.name}**: ${skill.description}\n`;
  }

  // On trigger match: inject full body
  if (userMessage) {
    const relevant = getRelevantSkills(userMessage, skills);
    for (const skill of relevant) {
      section += `\n### Skill: ${skill.name}\n${skill.body}\n`;
    }
  }

  return section;
}

module.exports = { loadSkills, reloadSkills, getRelevantSkills, buildSkillsPromptSection, parseFrontmatter };
