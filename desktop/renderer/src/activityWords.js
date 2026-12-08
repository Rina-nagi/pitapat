import { handoffModeUsesMemory } from './windowStatus.js';

export const WORK_WORDS = [
  'Nibbling', 'Scurrying', 'Squeaking', 'Burrowing', 'Foraging', 'Gnawing',
  'Scampering', 'Sniffing', 'Hoarding', 'Tunneling', 'Munching', 'Pattering',
  'Nesting', 'Skittering', 'Snuffling', 'Rummaging', 'Stashing',
];

export const COMPANION_WORDS = [
  'Stargazing', 'Moonbathing', 'Wishing', 'Glowing', 'Daydreaming', 'Musing',
  'Drifting', 'Wandering', 'Lingering', 'Humming', 'Whispering', 'Serenading',
  'Waltzing', 'Swaying', 'Blooming', 'Kindling',
];

export const activityWordsFor = compactKind => (!compactKind ? [] : handoffModeUsesMemory(compactKind) ? COMPANION_WORDS : WORK_WORDS);

export function syncActivityWord(activity, compactKind) {
  if (!activity || activity.endedAt != null || !compactKind) return activity;
  const words = activityWordsFor(compactKind);
  if (words.includes(activity.word)) return activity;
  return { ...activity, word: words[Math.floor(Math.random() * words.length)] };
}
