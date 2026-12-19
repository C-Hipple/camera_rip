// Long-running backend jobs (an import, a focus check, a GIF) stream newline-delimited
// JSON progress events. Hands each event to onEvent as it arrives.
export const readNDJSON = async (response, onEvent) => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const handleLine = (line) => {
        if (!line.trim()) return;
        try {
            onEvent(JSON.parse(line));
        } catch (e) {
            // Ignore malformed lines
        }
    };
    for (; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
            handleLine(buffer.slice(0, newlineIndex));
            buffer = buffer.slice(newlineIndex + 1);
        }
    }
    // Handle any trailing buffered line without a newline.
    handleLine(buffer + decoder.decode());
};
