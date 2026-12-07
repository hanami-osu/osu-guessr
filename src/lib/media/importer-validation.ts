/** Detects the audio container from magic bytes so the saved file extension always matches its content. */
export function detectAudioExtension(buffer: Uint8Array): ".ogg" | ".mp3" | null {
    if (buffer.length >= 4 && String.fromCharCode(...buffer.subarray(0, 4)) === "OggS") return ".ogg";
    if (buffer.length >= 3 && String.fromCharCode(...buffer.subarray(0, 3)) === "ID3") return ".mp3";
    if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return ".mp3";
    return null;
}
