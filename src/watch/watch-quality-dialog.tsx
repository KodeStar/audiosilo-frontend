import { useTranslation } from 'react-i18next';
import { create } from 'zustand';

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { formatBytes } from '@/lib/format';

import { watchLink } from './link';

/** What Send takes to the watch: the original files (their digest) or the watch copy. */
export type WatchQuality = { original?: string };

type Prompt = {
  title: string;
  /** The stored files' bytes, and the watch copy's estimate. */
  bytes: number;
  renditionBytes: number;
  digest: string;
  answer: (quality: WatchQuality | null) => void;
};

const usePrompt = create<{ prompt: Prompt | null }>(() => ({ prompt: null }));

/** Ask which copy of a book to send, on the app's AlertDialog (`WatchQualityDialog`). Null
 * cancels the send. A second ask while one is open cancels the first. */
export function askWatchQuality(
  title: string,
  offer: { bytes: number; renditionBytes: number; digest: string },
): Promise<WatchQuality | null> {
  return new Promise((resolve) => {
    usePrompt.getState().prompt?.answer(null);
    const answer = (quality: WatchQuality | null) => {
      if (usePrompt.getState().prompt === prompt) usePrompt.setState({ prompt: null });
      resolve(quality);
    };
    const prompt: Prompt = { title, ...offer, answer };
    usePrompt.setState({ prompt });
  });
}

/** The prompt `askWatchQuality` opens: both sizes, the watch copy as the main button. Escape
 * (web) and Android back cancel. */
export function WatchQualityDialog() {
  const { t } = useTranslation();
  const prompt = usePrompt((s) => s.prompt);
  return (
    <AlertDialog open={!!prompt} onOpenChange={(open) => !open && prompt?.answer(null)}>
      {prompt ? (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{prompt.title}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('library.bookActions.watchSizes', {
                original: formatBytes(prompt.bytes),
                rendition: formatBytes(prompt.renditionBytes),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              title={t('common.cancel')}
              variant="ghost"
              onPress={() => prompt.answer(null)}
            />
            <Button
              title={t('library.bookActions.watchOriginal')}
              variant="outline"
              onPress={() => prompt.answer({ original: prompt.digest })}
            />
            <Button title={t('library.bookActions.watchCopy')} onPress={() => prompt.answer({})} />
          </AlertDialogFooter>
        </AlertDialogContent>
      ) : null}
    </AlertDialog>
  );
}

/** Mounted once, in the root layout: nothing where the platform has no watch link. */
export const WatchQualityDialogHost = watchLink.supported ? WatchQualityDialog : () => null;
