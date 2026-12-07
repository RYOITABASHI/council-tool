import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const bundledDirectory = fileURLToPath(new URL('../../personas/', import.meta.url));
function isNonemptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}
function isPersonaMetadata(entry) {
    if (typeof entry !== 'object' || entry === null)
        return false;
    const { id, name, description, tags, blind_spot, verification_note } = entry;
    return isNonemptyString(id) && /^[a-z0-9][a-z0-9_-]*$/.test(id) &&
        isNonemptyString(name) && isNonemptyString(description) &&
        Array.isArray(tags) && tags.every(isNonemptyString) &&
        isNonemptyString(blind_spot) && isNonemptyString(verification_note);
}
function readPackageFile(directory, name) {
    const contents = readFileSync(join(directory, name), 'utf8');
    if (!isNonemptyString(contents))
        throw new Error(`empty package file: ${name}`);
    return contents;
}
export function loadPersonaRegistry(directory = process.env.COUNCIL_PERSONAS_DIR || bundledDirectory) {
    const registry = new Map();
    let manifest;
    try {
        manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    }
    catch (error) {
        console.error(`[personas] Could not read manifest in ${directory}:`, error);
        return registry;
    }
    if (!Array.isArray(manifest)) {
        console.error(`[personas] Expected an array in ${join(directory, 'manifest.json')}`);
        return registry;
    }
    for (const [index, entry] of manifest.entries()) {
        if (!isPersonaMetadata(entry)) {
            console.error(`[personas] Invalid manifest entry at index ${index} in ${directory}`);
            continue;
        }
        const { id, name, description, tags, blind_spot, verification_note } = entry;
        if (registry.has(id)) {
            console.error(`[personas] Duplicate persona id: ${id}`);
            continue;
        }
        const packageDirectory = join(directory, id);
        try {
            readPackageFile(packageDirectory, 'FIDELITY.md');
            registry.set(id, {
                id, name, description, tags, blind_spot, verification_note,
                skill: readPackageFile(packageDirectory, 'SKILL.md'),
                casebook: readPackageFile(packageDirectory, 'references/casebook.md'),
                voice: readPackageFile(packageDirectory, 'references/voice.md'),
            });
        }
        catch (error) {
            console.error(`[personas] Could not read package ${id}:`, error);
        }
    }
    return registry;
}
