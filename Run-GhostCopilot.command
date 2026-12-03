#!/bin/bash
cd "$(dirname "$0")"
echo "=========================================="
echo " Starting GhostCopilot on macOS (Intel x64)"
echo "=========================================="
if ! command -v node &> /dev/null; then
    echo "Node.js is not installed."
    echo "Please install Node.js (LTS) from https://nodejs.org/"
    read -p "Press Enter to exit..."
    exit 1
fi
if [ ! -d "node_modules" ]; then
    echo "Setting up dependencies..."
    npm install
fi
echo "Launching GhostCopilot..."
npm start
