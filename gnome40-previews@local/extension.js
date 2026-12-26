import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowPreview from 'resource:///org/gnome/shell/ui/windowPreview.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

function isMaximized(metaWindow) {
    if (!metaWindow)
        return false;
    if (typeof metaWindow.is_maximized === 'function')
        return metaWindow.is_maximized();
    return metaWindow.maximized_horizontally && metaWindow.maximized_vertically;
}

const RoundedCornersEffect = GObject.registerClass(
class RoundedCornersEffect extends Clutter.ShaderEffect {
    _init(radiusPx = 15) {
        super._init();
        this._radiusPx = radiusPx;
    }

    vfunc_get_static_snippet() {
        const decl = `
            uniform sampler2D tex;
            uniform float uWidth;
            uniform float uHeight;
            uniform float uRadius;
        `;
        const src = `
            cogl_color_out = cogl_color_in * texture2D(tex, vec2(cogl_tex_coord_in[0].xy));

            if (uWidth > 0.0 && uHeight > 0.0 && uRadius > 0.0) {
                vec2 bounds = vec2(uWidth, uHeight);
                vec2 pos = cogl_tex_coord_in[0].xy * bounds;
                vec2 halfSize = bounds * 0.5;

                float r = min(uRadius, min(halfSize.x, halfSize.y));
                vec2 p = abs(pos - halfSize) - (halfSize - vec2(r, r));
                float dist = length(max(p, vec2(0.0, 0.0))) + min(max(p.x, p.y), 0.0) - r;
                float alpha = clamp(0.5 - dist, 0.0, 1.0);
                cogl_color_out *= alpha;
            }
        `;
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, null);
        snippet.set_replace(src);
        return snippet;
    }

    vfunc_paint_target(node, paintContext) {
        if (this.actor) {
            const [width, height] = this.actor.get_size();
            const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);

            this.set_uniform_float('uWidth', 1, [width]);
            this.set_uniform_float('uHeight', 1, [height]);
            this.set_uniform_float('uRadius', 1, [this._radiusPx * scaleFactor]);
        }

        super.vfunc_paint_target(node, paintContext);
    }
});

const PanelCornerEffect = GObject.registerClass(
class PanelCornerEffect extends Clutter.ShaderEffect {
    _init(isRight) {
        super._init();
        this._isRight = isRight;
    }

    vfunc_get_static_snippet() {
        const decl = `
            uniform sampler2D tex;
            uniform float uWidth;
            uniform float uHeight;
            uniform float uIsRight;
        `;
        const src = `
            cogl_color_out = cogl_color_in * texture2D(tex, vec2(cogl_tex_coord_in[0].xy));

            if (uWidth > 0.0 && uHeight > 0.0) {
                vec2 bounds = vec2(uWidth, uHeight);
                vec2 pos = cogl_tex_coord_in[0].xy * bounds;
                float r = min(uWidth, uHeight);
                vec2 center = uIsRight > 0.5 ? vec2(0.0, uHeight) : vec2(uWidth, uHeight);
                float dist = length(pos - center);
                float alpha = clamp(dist - r + 0.5, 0.0, 1.0);
                cogl_color_out *= alpha;
            }
        `;
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, decl, null);
        snippet.set_replace(src);
        return snippet;
    }

    vfunc_paint_target(node, paintContext) {
        if (this.actor) {
            const [width, height] = this.actor.get_size();
            this.set_uniform_float('uWidth', 1, [width]);
            this.set_uniform_float('uHeight', 1, [height]);
            this.set_uniform_float('uIsRight', 1, [this._isRight ? 1.0 : 0.0]);
        }

        super.vfunc_paint_target(node, paintContext);
    }
});

export default class Gnome40PreviewsExtension extends Extension {
    enable() {
        this._injectionManager = new InjectionManager();
        this._effects = new Set();

        // 1. Revert fcc80407e padding on a copy so _windowSlotsBox stays unshrunk
        this._injectionManager.overrideMethod(
            Workspace.WorkspaceLayout.prototype,
            '_adjustSpacingAndPadding',
            originalMethod => {
                return function (rowSpacing, colSpacing, containerBox) {
                    if (!this._sortedWindows || this._sortedWindows.length === 0)
                        return [rowSpacing, colSpacing, containerBox];

                    const rowProbe = rowSpacing ?? 0;
                    const colProbe = colSpacing ?? 0;
                    const [adjRow, adjCol] = originalMethod.call(
                        this,
                        rowProbe,
                        colProbe,
                        null
                    );

                    const outRow = rowSpacing != null ? adjRow : rowSpacing;
                    const outCol = colSpacing != null ? adjCol : colSpacing;

                    if (containerBox) {
                        const paddedBox = containerBox.copy();
                        const oversize = adjRow - rowProbe;
                        const window = this._sortedWindows[0];
                        const [topOverlap, bottomOverlap] = window.overlapHeights();
                        const overlap = Math.max(topOverlap, bottomOverlap);

                        const xPad = oversize;
                        const yPad = oversize + overlap;

                        if (paddedBox.x1 + xPad <= paddedBox.x2 - xPad) {
                            paddedBox.x1 += xPad;
                            paddedBox.x2 -= xPad;
                        }
                        if (paddedBox.y1 + yPad <= paddedBox.y2 - yPad) {
                            paddedBox.y1 += yPad;
                            paddedBox.y2 -= yPad;
                        }

                        return [outRow, outCol, paddedBox];
                    }

                    return [outRow, outCol, containerBox];
                };
            }
        );

        // 2. Round maximized window previews and add a drop shadow behind them
        const effects = this._effects;
        this._injectionManager.overrideMethod(
            WindowPreview.WindowPreview.prototype,
            '_init',
            originalMethod => {
                return function (...args) {
                    originalMethod.apply(this, args);

                    const actor = this.windowContainer;
                    if (!actor || !isMaximized(this.metaWindow))
                        return;

                    // Keep radius matched between the clip shader and shadow widget (use 12 if preferred)
                    const radius = 15;
                    const effect = new RoundedCornersEffect(radius);
                    actor.add_effect(effect);

                    const shadow = new St.Widget({
                        reactive: false,
                        style: `border-radius: ${radius}px; background-color: transparent; box-shadow: 0 8px 28px 0 rgba(0, 0, 0, 0.45);`,
                        pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
                    });
                    shadow.add_constraint(new Clutter.BindConstraint({
                        source: actor,
                        coordinate: Clutter.BindCoordinate.ALL,
                    }));
                    this.insert_child_below(shadow, actor);

                    const bindings = [
                        actor.bind_property('scale-x', shadow, 'scale-x', GObject.BindingFlags.SYNC_CREATE),
                        actor.bind_property('scale-y', shadow, 'scale-y', GObject.BindingFlags.SYNC_CREATE),
                        actor.bind_property('translation-x', shadow, 'translation-x', GObject.BindingFlags.SYNC_CREATE),
                        actor.bind_property('translation-y', shadow, 'translation-y', GObject.BindingFlags.SYNC_CREATE),
                    ];

                    const overviewAdj = this._overviewAdjustment;
                    const entry = {
                        actor,
                        effect,
                        shadow,
                        bindings,
                        overviewAdj,
                        destroyId: 0,
                        shadowDestroyId: 0,
                        opacityId: 0,
                        overviewId: 0,
                    };

                    const syncOpacity = () => {
                        if (!entry.shadow)
                            return;
                        const progress = overviewAdj
                            ? Math.max(0, Math.min(1, overviewAdj.value))
                            : 1;
                        entry.shadow.opacity = Math.round(actor.opacity * progress);
                    };

                    entry.opacityId = actor.connect('notify::opacity', syncOpacity);
                    if (overviewAdj)
                        entry.overviewId = overviewAdj.connect('notify::value', syncOpacity);

                    entry.shadowDestroyId = shadow.connect('destroy', () => {
                        entry.shadow = null;
                    });
                    entry.destroyId = actor.connect('destroy', () => {
                        if (entry.overviewId && entry.overviewAdj)
                            entry.overviewAdj.disconnect(entry.overviewId);
                        for (const binding of entry.bindings)
                            binding.unbind();
                        if (entry.shadow) {
                            entry.shadow.disconnect(entry.shadowDestroyId);
                            entry.shadow.destroy();
                            entry.shadow = null;
                        }
                        effects.delete(entry);
                    });

                    effects.add(entry);
                    syncOpacity();
                };
            }
        );

        // 3. Restore concave top panel corners
        // 9 matches GNOME 40.0's .panel-corner; change to 15 to match libadwaita windows
        this._panelCornerRadius = 9;
        this._corners = [false, true].map(isRight => {
            const actor = new St.Widget({
                reactive: false,
                style: 'background-color: #000000;',
            });
            const effect = new PanelCornerEffect(isRight);
            actor.add_effect(effect);
            Main.layoutManager.addChrome(actor, {
                affectsStruts: false,
                trackFullscreen: true,
            });
            return {actor, effect, isRight};
        });

        const panelBox = Main.layoutManager.panelBox;
        const themeContext = St.ThemeContext.get_for_stage(global.stage);
        this._panelCornerSignals = [
            {obj: panelBox, id: panelBox.connect('notify::allocation', () => this._syncPanelCornerLayout())},
            {obj: Main.layoutManager, id: Main.layoutManager.connect('monitors-changed', () => this._syncPanelCornerLayout())},
            {obj: themeContext, id: themeContext.connect('notify::scale-factor', () => this._syncPanelCornerLayout())},
            {obj: Main.panel, id: Main.panel.connect('style-changed', () => this._syncPanelCornerColor())},
            {obj: Main.overview, id: Main.overview.connect('showing', () => this._setPanelCornerOpacity(0, true))},
            {obj: Main.overview, id: Main.overview.connect('hiding', () => this._setPanelCornerOpacity(255, true))},
            {obj: Main.overview, id: Main.overview.connect('hidden', () => this._syncPanelCornerColor())},
        ];

        this._syncPanelCornerLayout();
        this._syncPanelCornerColor();
        this._setPanelCornerOpacity(Main.overview.visible ? 0 : 255, false);
    }

    _syncPanelCornerLayout() {
        const panelBox = Main.layoutManager.panelBox;
        if (!this._corners || !panelBox || panelBox.width <= 0 || panelBox.height <= 0)
            return;

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const size = Math.round(this._panelCornerRadius * scaleFactor);
        const y = Math.round(panelBox.y + panelBox.height);

        for (const {actor, isRight} of this._corners) {
            const x = isRight
                ? Math.round(panelBox.x + panelBox.width - size)
                : Math.round(panelBox.x);

            if (actor.width !== size || actor.height !== size)
                actor.set_size(size, size);
            if (actor.x !== x || actor.y !== y)
                actor.set_position(x, y);
        }
    }

    _syncPanelCornerColor() {
        if (!this._corners || Main.overview.visible || !Main.panel.get_stage())
            return;

        const c = Main.panel.get_theme_node().get_background_color();
        const style = c.alpha > 0
            ? `background-color: rgba(${c.red}, ${c.green}, ${c.blue}, ${c.alpha / 255});`
            : 'background-color: transparent;';

        for (const {actor} of this._corners)
            actor.set_style(style);
    }

    _setPanelCornerOpacity(targetOpacity, animate) {
        if (!this._corners)
            return;

        for (const {actor} of this._corners) {
            actor.remove_all_transitions();
            if (animate) {
                actor.ease({
                    opacity: targetOpacity,
                    duration: 250,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            } else {
                actor.opacity = targetOpacity;
            }
        }
    }

    disable() {
        if (this._panelCornerSignals) {
            for (const {obj, id} of this._panelCornerSignals)
                obj.disconnect(id);
            this._panelCornerSignals = null;
        }

        if (this._corners) {
            for (const {actor, effect} of this._corners) {
                actor.remove_all_transitions();
                Main.layoutManager.removeChrome(actor);
                actor.remove_effect(effect);
                actor.destroy();
            }
            this._corners = null;
        }

        if (this._effects) {
            for (const entry of this._effects) {
                entry.actor.disconnect(entry.destroyId);
                entry.actor.disconnect(entry.opacityId);
                if (entry.overviewId && entry.overviewAdj)
                    entry.overviewAdj.disconnect(entry.overviewId);
                entry.actor.remove_effect(entry.effect);
                for (const binding of entry.bindings)
                    binding.unbind();
                if (entry.shadow) {
                    entry.shadow.disconnect(entry.shadowDestroyId);
                    entry.shadow.destroy();
                    entry.shadow = null;
                }
            }
            this._effects.clear();
            this._effects = null;
        }

        this._injectionManager?.clear();
        this._injectionManager = null;
    }
}
