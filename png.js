export function pngDimensions(image) {
    if (image.length < 24 || image.readUInt32BE(0) !== 0x89504e47 || image.readUInt32BE(12) !== 0x49484452)
        throw Error("Safari returned an invalid screenshot.");
    const width = image.readUInt32BE(16);
    const height = image.readUInt32BE(20);
    if (!width || !height) throw Error("Safari returned an empty screenshot.");
    return { width, height };
}
