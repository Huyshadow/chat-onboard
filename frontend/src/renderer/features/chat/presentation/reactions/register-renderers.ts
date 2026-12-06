import { JsSpriteRenderer } from '../../adapters/reaction-anim/js-sprite-renderer';
import { ReactionRendererFactory } from '../../adapters/reaction-anim/renderer-factory';
import { reactionSprite } from './reaction-assets';

// Renderers that need this build's asset lookup are registered here, in the presentation layer that owns the assets (an
// adapter may not import it). Imported for its effect by the page renderer (renderer-context.tsx) and the load seam.
ReactionRendererFactory.register('js-sprite', (opts) => new JsSpriteRenderer({ ...opts, sprite: reactionSprite }));
