export function setupFileImport({ dropZone, fileInput, addTrackFromArrayBuffer }) {
    async function handleFiles(files) {
        for (const file of files) {
            if (!file.type.startsWith('audio/') && !/\.(wav|mp3|ogg|flac|aac|m4a|webm)$/i.test(file.name)) continue;
            try {
                const bpm = file.name.match(/(\d{2,3})[\s_-]?bpm/i)?.[1]; // sample packs often name it
                await addTrackFromArrayBuffer(await file.arrayBuffer(), file.name.replace(/\.[^/.]+$/, ''), bpm);
            } catch (err) {
                console.error('Failed to decode audio:', err);
            }
        }
    }

    dropZone.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', () => {
        handleFiles([...fileInput.files]); // copied, as clearing the input empties its list
        fileInput.value = '';
    });

    dropZone.addEventListener('dragover', e => {
        e.preventDefault();
        dropZone.classList.add('dragover');
    });

    dropZone.addEventListener('dragleave', () => {
        dropZone.classList.remove('dragover');
    });

    // The file itself is picked up by the page-wide drop handler below.
    dropZone.addEventListener('drop', () => dropZone.classList.remove('dragover'));

    document.body.addEventListener('dragover', e => e.preventDefault());
    document.body.addEventListener('drop', e => {
        e.preventDefault();
        handleFiles([...e.dataTransfer.files]);
    });
}
