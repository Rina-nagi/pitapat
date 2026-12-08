import { plain } from '../src/plain.js';
import { encoded, bare } from '../src/segments.js';
import { attachment, query } from '../src/conditional.js';
import { pair } from '../src/host.js';
import { review, shadow } from '../src/constPath.js';
import { letPath } from '../src/letPath.js';
import { glued, concat, versioned, fixedTail, threeParts, many, classes, label } from '../src/unreadable.js';
import { deep, siblingPrefix, inlinePrefix, notApi, deepOrigin, doubled, swapDeep } from '../src/deepConst.js';
import { Panel } from '../src/Panel.jsx';
import { swap, splice } from '../src/prefix.js';
import { multi } from '../src/multiline.js';
import { fake } from '../src/fake.js';
import { presence } from '../src/unlisted.js';
import { accept, tail, shadowed } from '../src/helperPath.js';

export const load = () => import('../src/lazy.js');
export default [plain, encoded, bare, attachment, query, pair, review, shadow, letPath, glued, concat, versioned, Panel, swap, splice, multi, fake, presence, accept, tail, shadowed, fixedTail, threeParts, deep, siblingPrefix, inlinePrefix, notApi, deepOrigin, doubled, swapDeep, many, classes, label];
