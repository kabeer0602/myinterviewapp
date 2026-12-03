#!/bin/bash
cd "$(dirname "$0")"
echo "=========================================="
echo " Building GhostCopilot .dmg for macOS Intel (x64)"
echo "=========================================="
if ! command -v node &> /dev/null; then
    echo "Node.js is not installed."
    echo "Please install Node.js (LTS) from https://nodejs.org/"
    read -p "Press Enter to exit..."
    exit 1
fi
echo "1. Installing dependencies..."
npm install
echo "2. Packaging app for darwin-x64..."
npx electron-packager . GhostCopilot --platform=darwin --arch=x64 --out=dist --overwrite
echo "3. Creating DMG installer..."
npx electron-installer-dmg dist/GhostCopilot-darwin-x64/GhostCopilot.app GhostCopilot-Intel-x64 --overwrite
echo "=========================================="
echo " SUCCESS! DMG created: GhostCopilot-Intel-x64.dmg"
echo "=========================================="
read -p "Press Enter to exit..."
