export function pngDimensions(image) {
    if (image.length < 24 || image.readUInt32BE(0) !== 0x89504e47 || image.readUInt32BE(12) !== 0x49484452)
        throw Error("Safari returned an invalid screenshot.");
    const width = image.readUInt32BE(16);
    const height = image.readUInt32BE(20);
    if (!width || !height) throw Error("Safari returned an empty screenshot.");
    return { width, height };
}

export function jpegDimensions(image) {
    if (image.length < 4 || image[0] !== 0xff || image[1] !== 0xd8)
        throw Error("Safari returned an invalid frame.");
    for (let offset = 2; offset + 9 < image.length;) {
        if (image[offset] !== 0xff) {
            offset++;
            continue;
        }
        const marker = image[offset + 1];
        const length = image.readUInt16BE(offset + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            const height = image.readUInt16BE(offset + 5);
            const width = image.readUInt16BE(offset + 7);
            if (!width || !height) throw Error("Safari returned an empty frame.");
            return { width, height };
        }
        if (length < 2) break;
        offset += 2 + length;
    }
    throw Error("Safari returned a frame without dimensions.");
}

export function imageDimensions(image) {
    return image.length > 3 && image[0] === 0xff && image[1] === 0xd8
        ? jpegDimensions(image)
        : pngDimensions(image);
}
