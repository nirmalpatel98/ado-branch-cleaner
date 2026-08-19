# Azure DevOps Bulk Branch Deleter v3

Chrome MV3 extension for Azure DevOps Branches pages.

## v1.1 changes

- Uses fixed-position checkbox overlays anchored to the actual visible branch text.
- Avoids Azure DevOps flex/virtualized-row clipping that can hide injected controls.
- Repositions checkboxes while scrolling/resizing.
- Detects visible branch names without relying on Azure DevOps CSS class names.
- Ignores the extension toolbar itself during DOM scanning.

## Install

1. Extract the zip.
2. Open chrome://extensions.
3. Enable Developer mode.
4. Load unpacked and select the extracted folder.
5. Open the Azure DevOps repository Branches page.
6. Open the extension, enable branch selection, save, then refresh the page.

## Safety

Default protected branches: main, master, develop, development, uat, qa, stage, staging, production, prod.
Test with disposable branches before deleting real branches.
