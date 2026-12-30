import { useEffect, useState } from 'react';

/** False while this browser tab is in the background or minimized. */
export const usePageVisible = (): boolean => {
    const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
    useEffect(() => {
        const update = () => setVisible(document.visibilityState !== 'hidden');
        document.addEventListener('visibilitychange', update);
        return () => document.removeEventListener('visibilitychange', update);
    }, []);
    return visible;
};
