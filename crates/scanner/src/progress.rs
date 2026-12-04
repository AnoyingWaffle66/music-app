use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanPhase {
    DiscoveringFiles,
    ReadingTags,
    UpdatingIndex,
    UpdatingArtwork,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct ScanProgress {
    pub phase: ScanPhase,
    pub position: u64,
    pub total: Option<u64>,
}

/// Creates a bar for each phase of a scan. An unknown total is indeterminate.
pub trait MultiProgressBar: Sync {
    fn start(&self, phase: ScanPhase, total: Option<u64>) -> Box<dyn ProgressBar + '_>;
}

/// Receives work from the scanner, including its parallel file readers.
pub trait ProgressBar: Send + Sync {
    fn advance(&self, amount: u64);
    fn finish(&self);
}

pub struct NoProgress;

impl MultiProgressBar for NoProgress {
    fn start(&self, _: ScanPhase, _: Option<u64>) -> Box<dyn ProgressBar + '_> {
        Box::new(NoProgress)
    }
}

impl ProgressBar for NoProgress {
    fn advance(&self, _: u64) {}
    fn finish(&self) {}
}

/// Reports progress to an IPC or UI callback. Phase changes and completion
/// are always sent. Intermediate updates are limited to ten per second.
pub struct CallbackProgress<F>(pub F);

impl<F: Fn(ScanProgress) + Sync> MultiProgressBar for CallbackProgress<F> {
    fn start(&self, phase: ScanPhase, total: Option<u64>) -> Box<dyn ProgressBar + '_> {
        let progress = ScanProgress {
            phase,
            position: 0,
            total,
        };
        (self.0)(progress);
        Box::new(CallbackBar {
            emit: &self.0,
            state: Mutex::new((progress, Instant::now())),
        })
    }
}

struct CallbackBar<'a, F> {
    emit: &'a F,
    state: Mutex<(ScanProgress, Instant)>,
}

impl<F: Fn(ScanProgress) + Sync> ProgressBar for CallbackBar<'_, F> {
    fn advance(&self, amount: u64) {
        let mut state = self.state.lock().unwrap();
        state.0.position += amount;
        if state.1.elapsed() >= Duration::from_millis(100) {
            (self.emit)(state.0);
            state.1 = Instant::now();
        }
    }

    fn finish(&self) {
        (self.emit)(self.state.lock().unwrap().0);
    }
}

#[cfg(feature = "indicatif")]
impl MultiProgressBar for indicatif::MultiProgress {
    fn start(&self, phase: ScanPhase, total: Option<u64>) -> Box<dyn ProgressBar + '_> {
        let bar = self.add(match total {
            Some(total) => indicatif::ProgressBar::new(total),
            None => indicatif::ProgressBar::new_spinner(),
        });
        bar.set_message(match phase {
            ScanPhase::DiscoveringFiles => "Finding music files",
            ScanPhase::ReadingTags => "Reading track metadata",
            ScanPhase::UpdatingIndex => "Updating the library index",
            ScanPhase::UpdatingArtwork => "Updating artwork",
        });
        let template = if total.is_some() {
            "{wide_bar} {pos}/{len} {msg}"
        } else {
            "{spinner} {pos} {msg}"
        };
        bar.set_style(indicatif::ProgressStyle::with_template(template).unwrap());
        Box::new(bar)
    }
}

#[cfg(feature = "indicatif")]
impl ProgressBar for indicatif::ProgressBar {
    fn advance(&self, amount: u64) {
        self.inc(amount);
    }
    fn finish(&self) {
        indicatif::ProgressBar::finish(self);
    }
}
