"use strict";

import { formattingSettings } from "powerbi-visuals-utils-formattingmodel";

import FormattingSettingsCard = formattingSettings.SimpleCard;
import FormattingSettingsSlice = formattingSettings.Slice;
import FormattingSettingsModel = formattingSettings.Model;

class ViewportCardSettings extends FormattingSettingsCard {
    backgroundColor = new formattingSettings.ColorPicker({
        name: "backgroundColor",
        displayName: "Background Color",
        value: { value: "#0f172a" }
    });

    showGrid = new formattingSettings.ToggleSwitch({
        name: "showGrid",
        displayName: "Show Ground Grid",
        value: true
    });

    showToolbar = new formattingSettings.ToggleSwitch({
        name: "showToolbar",
        displayName: "Show Toolbar",
        value: true
    });

    name: string = "viewport";
    displayName: string = "Viewport";
    slices: Array<FormattingSettingsSlice> = [
        this.backgroundColor,
        this.showGrid,
        this.showToolbar
    ];
}

class AppearanceCardSettings extends FormattingSettingsCard {
    highlightColor = new formattingSettings.ColorPicker({
        name: "highlightColor",
        displayName: "Selection Highlight Color",
        value: { value: "#38bdf8" }
    });

    ghostOpacity = new formattingSettings.NumUpDown({
        name: "ghostOpacity",
        displayName: "Unmatched Ghost Opacity (%)",
        value: 14
    });

    hideSpacesByDefault = new formattingSettings.ToggleSwitch({
        name: "hideSpacesByDefault",
        displayName: "Hide IfcSpace by Default",
        value: true
    });

    name: string = "appearance";
    displayName: string = "Appearance";
    slices: Array<FormattingSettingsSlice> = [
        this.highlightColor,
        this.ghostOpacity,
        this.hideSpacesByDefault
    ];
}

export class VisualFormattingSettingsModel extends FormattingSettingsModel {
    viewportCard = new ViewportCardSettings();
    appearanceCard = new AppearanceCardSettings();

    cards = [this.viewportCard, this.appearanceCard];
}
