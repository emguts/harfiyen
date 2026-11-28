import { ADTS, BlobSource, FLAC, Input, MATROSKA, MP3, MP4, OGG, QTFF, WAVE, WEBM } from "mediabunny";

/**
 * The containers Harfiyen opens (see ACCEPT in useProjectLifecycle.ts): .mp4/.m4v/.m4a, .mov, .mkv, .webm,
 * .wav, .ogg/.opus, .flac, .mp3 and .aac. In ALL_FORMATS' order, without HLS and MPEG-TS, whose demuxers
 * every worker that reads a file would otherwise carry.
 */
export const INPUT_FORMATS = [MP4, QTFF, MATROSKA, WEBM, WAVE, OGG, FLAC, MP3, ADTS];

/** Opens a media file for reading. */
export const openInput = (file: Blob) => new Input({ source: new BlobSource(file), formats: INPUT_FORMATS });
