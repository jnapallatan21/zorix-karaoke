# Zorix Karaoke (PWA)

Installable Progressive Web App for Zorix Karaoke parties.

## Architecture
- **Frontend**: This repo (Vercel)
- **Backend**: Google Apps Script + Google Sheets + Google Drive (MIDI + SoundFont)

## Deploy to Vercel
1. Go to [vercel.com/new](https://vercel.com/new)
2. Import this repository
3. Deploy (no build command needed — static site)

## Features
- Host party on TV / large screen
- Guests join from phones via party code / QR
- Full MIDI karaoke engine with SoundFont support
- Queue, priority songs, reactions, history

## Local development
Just serve the folder with any static server:
```bash
npx serve .
```
