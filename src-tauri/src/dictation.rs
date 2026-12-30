//! Voice input with on-device speech recognition. Audio comes from the default
//! microphone through AVAudioEngine. Results stream to the webview as
//! `dictation` events: `{ text, final }` while listening, then
//! `{ ended: true, error? }` once it stops.
//!
//! Audio capture lives on the main thread. Callbacks return there for state updates.

use serde::Serialize;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Serialize, Default)]
pub struct DictationEvent {
    pub text: Option<String>,
    #[serde(rename = "final")]
    pub is_final: bool,
    pub ended: bool,
    pub error: Option<String>,
}

#[cfg(target_os = "macos")]
mod imp {
    use super::DictationEvent;
    use block2::RcBlock;
    use objc2::AnyThread;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObjectProtocol, ProtocolObject};
    use objc2_avf_audio::{AVAudioEngine, AVAudioPCMBuffer, AVAudioTime};
    use objc2_foundation::{NSError, NSNotification, NSNotificationCenter};
    use objc2_speech::{
        SFSpeechAudioBufferRecognitionRequest, SFSpeechRecognitionResult, SFSpeechRecognitionTask, SFSpeechRecognizer,
        SFSpeechRecognizerAuthorizationStatus,
    };
    use std::cell::RefCell;
    use std::ptr::NonNull;
    use tauri::{AppHandle, Emitter};

    struct Session {
        /// Callbacks of an older (cancelled) session must not touch a newer one.
        id: u64,
        engine: Retained<AVAudioEngine>,
        request: Retained<SFSpeechAudioBufferRecognitionRequest>,
        task: Retained<SFSpeechRecognitionTask>,
        /// AVAudioEngineConfigurationChangeNotification observer (removed on teardown).
        route_observer: Retained<ProtocolObject<dyn NSObjectProtocol>>,
        // Kept alive for the session.
        _recognizer: Retained<SFSpeechRecognizer>,
    }

    static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    /// Bumped by every start/stop: a permission prompt answered after the
    /// user already stopped (or restarted) must not start the microphone.
    static REQUEST: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    thread_local! {
        static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
    }

    fn emit(app: &AppHandle, e: DictationEvent) {
        let _ = app.emit("dictation", e);
    }

    fn ended(app: &AppHandle, error: Option<String>) {
        emit(app, DictationEvent { ended: true, error, ..Default::default() });
    }

    const DENIED: &str = "Speech recognition is blocked. Allow it in System Settings › Privacy & Security › Speech Recognition (and Microphone).";

    pub fn start(app: AppHandle) -> Result<(), String> {
        let request = REQUEST.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        // A session that never reported its end shouldn't block a new one.
        if is_running() {
            cancel();
        }
        let status = unsafe { SFSpeechRecognizer::authorizationStatus() };
        if status == SFSpeechRecognizerAuthorizationStatus::NotDetermined {
            // First use: macOS shows its permission prompt; start once allowed.
            let app2 = app.clone();
            let handler = RcBlock::new(move |s: SFSpeechRecognizerAuthorizationStatus| {
                let app3 = app2.clone();
                let _ = app2.run_on_main_thread(move || {
                    if REQUEST.load(std::sync::atomic::Ordering::Acquire) != request {
                        // Stopped or restarted while the prompt was up.
                        ended(&app3, None);
                    } else if s == SFSpeechRecognizerAuthorizationStatus::Authorized {
                        if let Err(e) = begin(app3.clone()) {
                            ended(&app3, Some(e));
                        }
                    } else {
                        ended(&app3, Some(DENIED.into()));
                    }
                });
            });
            unsafe { SFSpeechRecognizer::requestAuthorization(&handler) };
            return Ok(());
        }
        if status != SFSpeechRecognizerAuthorizationStatus::Authorized {
            return Err(DENIED.into());
        }
        begin(app)
    }

    fn begin(app: AppHandle) -> Result<(), String> {
        if is_running() {
            cancel();
        }
        unsafe {
            let recognizer = SFSpeechRecognizer::init(SFSpeechRecognizer::alloc())
                .ok_or_else(|| "Speech recognition isn't available for this locale.".to_string())?;
            if !recognizer.supportsOnDeviceRecognition() {
                return Err("On-device dictation is unavailable for this language. You can still type your review.".into());
            }
            if !recognizer.isAvailable() {
                return Err("On-device dictation isn't available right now. You can still type your review.".into());
            }
            let request = SFSpeechAudioBufferRecognitionRequest::new();
            request.setShouldReportPartialResults(true);
            request.setAddsPunctuation(true);
            request.setRequiresOnDeviceRecognition(true);

            let engine = AVAudioEngine::new();
            let input = engine.inputNode();
            // The hardware side of the input node says whether a device exists.
            let hw = input.inputFormatForBus(0);
            if hw.sampleRate() == 0.0 || hw.channelCount() == 0 {
                return Err("No microphone input available. Check System Settings › Sound › Input, and that EasyDiff may use the microphone.".into());
            }
            let req = request.clone();
            let tap = RcBlock::new(move |buffer: NonNull<AVAudioPCMBuffer>, _when: NonNull<AVAudioTime>| {
                req.appendAudioPCMBuffer(buffer.as_ref());
            });
            // `nil` format = the bus's own format. Passing a format read a
            // moment earlier raises an NSException ("format.sampleRate ==
            // hwFormat.sampleRate") if the input device changes between reading the format and installing the tap.
            input.installTapOnBus_bufferSize_format_block(0, 1024, None, RcBlock::as_ptr(&tap));

            let id = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let app2 = app.clone();
            let handler = RcBlock::new(move |result: *mut SFSpeechRecognitionResult, error: *mut NSError| {
                let mut finished = false;
                if let Some(result) = result.as_ref() {
                    if !is_current_on_any_thread(id) {
                        return;
                    }
                    let text = result.bestTranscription().formattedString().to_string();
                    let is_final = result.isFinal();
                    finished = is_final;
                    emit(&app2, DictationEvent { text: Some(text), is_final, ..Default::default() });
                }
                let err = error.as_ref().map(|e| e.localizedDescription().to_string());
                if finished || err.is_some() {
                    let app3 = app2.clone();
                    let _ = app2.run_on_main_thread(move || {
                        if !is_current(id) {
                            return; // a newer session replaced this one
                        }
                        teardown();
                        ended(&app3, if finished { None } else { err });
                    });
                }
            });
            CURRENT.store(id, std::sync::atomic::Ordering::Release);
            let task = recognizer.recognitionTaskWithRequest_resultHandler(&request, &handler);

            engine.prepare();
            if let Err(e) = engine.startAndReturnError() {
                CURRENT.store(0, std::sync::atomic::Ordering::Release);
                task.cancel();
                input.removeTapOnBus(0);
                return Err(format!("Couldn't start the microphone: {}", e.localizedDescription()));
            }
            // A device or route change stops
            // the engine silently: end the session instead of "listening" to nothing.
            // The callback comes on an internal queue; tear down on the main thread.
            let app_route = app.clone();
            let on_route = RcBlock::new(move |_n: NonNull<NSNotification>| {
                let app4 = app_route.clone();
                let _ = app_route.run_on_main_thread(move || {
                    if is_current(id) {
                        cancel();
                        ended(&app4, Some("The microphone changed. Start dictation again.".into()));
                    }
                });
            });
            let route_observer = NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
                Some(objc2_avf_audio::AVAudioEngineConfigurationChangeNotification),
                Some(&engine),
                None,
                &on_route,
            );
            SESSION.with(|s| {
                *s.borrow_mut() = Some(Session { id, engine, request, task, route_observer, _recognizer: recognizer })
            });
            emit(&app, DictationEvent::default());
            Ok(())
        }
    }

    /// Stop listening; the final result still arrives as an event.
    pub fn stop() {
        REQUEST.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        SESSION.with(|s| {
            if let Some(sess) = s.borrow().as_ref() {
                unsafe {
                    sess.engine.stop();
                    sess.engine.inputNode().removeTapOnBus(0);
                    sess.request.endAudio();
                    sess.task.finish();
                }
            }
        });
    }

    fn cancel() {
        SESSION.with(|s| {
            if let Some(sess) = s.borrow().as_ref() {
                unsafe { sess.task.cancel() };
            }
        });
        teardown();
    }

    fn teardown() {
        SESSION.with(|s| {
            if let Some(sess) = s.borrow_mut().take() {
                CURRENT.store(0, std::sync::atomic::Ordering::Release);
                unsafe {
                    NSNotificationCenter::defaultCenter().removeObserver(ProtocolObject::as_ref(&*sess.route_observer));
                    sess.engine.stop();
                    sess.engine.inputNode().removeTapOnBus(0);
                }
            }
        });
    }

    /// Id of the live session (0 = none), readable from the recognition thread.
    static CURRENT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn is_current_on_any_thread(id: u64) -> bool {
        CURRENT.load(std::sync::atomic::Ordering::Acquire) == id
    }

    fn is_current(id: u64) -> bool {
        SESSION.with(|s| s.borrow().as_ref().is_some_and(|sess| sess.id == id))
    }

    pub fn is_running() -> bool {
        SESSION.with(|s| s.borrow().is_some())
    }
}

#[cfg(target_os = "macos")]
pub use imp::{start, stop};

#[cfg(not(target_os = "macos"))]
pub fn start(_app: tauri::AppHandle) -> Result<(), String> {
    Err("Voice input is only available on macOS.".into())
}

#[cfg(not(target_os = "macos"))]
pub fn stop() {}
