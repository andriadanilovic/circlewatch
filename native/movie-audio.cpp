// movie-audio.exe <process id>
//
// Captures the sound of ONE program (and the programs it starts) with Windows' process
// loopback (Windows 10 2004 / build 19041 and newer), the way Discord shares an app's sound.
// CircleWatch uses it to stream only the movie player's sound: voice-chat apps and other
// sounds on the host's PC are left out, so friends don't hear themselves.
//
// Output on stdout: raw 16-bit signed little-endian PCM, 48000 Hz, 2 channels (interleaved).
// Silence is written while the player is quiet, so the stream keeps a steady pace.
// Exits when stdout is closed or the target process ends. Errors go to stderr.
//
// Built on GitHub (see .github/workflows/build.yml) with:
//   cl /O2 /EHsc /std:c++17 native\movie-audio.cpp ole32.lib mmdevapi.lib

#define NOMINMAX
#include <windows.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmdeviceapi.h>
#include <wrl/implements.h>

#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <io.h>
#include <vector>

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Make;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;
using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::FtmBase;

static const UINT32 RATE = 48000;
static const UINT16 CHANNELS = 2;
static const UINT16 BYTES_PER_FRAME = CHANNELS * 2;

class ActivationHandler : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
 public:
  HANDLE done = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  HRESULT result = E_FAIL;
  ComPtr<IAudioClient> client;

  STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* op) override {
    HRESULT activateResult = E_FAIL;
    ComPtr<IUnknown> unknown;
    HRESULT hr = op->GetActivateResult(&activateResult, &unknown);
    if (SUCCEEDED(hr)) hr = activateResult;
    if (SUCCEEDED(hr)) hr = unknown.As(&client);
    result = hr;
    SetEvent(done);
    return S_OK;
  }
};

static int fail(const char* what, HRESULT hr) {
  fprintf(stderr, "movie-audio: %s failed (0x%08lx)\n", what, (unsigned long)hr);
  return 1;
}

static bool writeAll(const void* data, size_t bytes) {
  if (fwrite(data, 1, bytes, stdout) != bytes) return false;
  return fflush(stdout) == 0;
}

int wmain(int argc, wchar_t** argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: movie-audio <process id>\n");
    return 2;
  }
  DWORD pid = wcstoul(argv[1], nullptr, 10);
  HANDLE target = OpenProcess(SYNCHRONIZE, FALSE, pid);
  if (!target) return fail("OpenProcess", HRESULT_FROM_WIN32(GetLastError()));

  _setmode(_fileno(stdout), _O_BINARY);
  HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(hr)) return fail("CoInitializeEx", hr);

  AUDIOCLIENT_ACTIVATION_PARAMS params = {};
  params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
  params.ProcessLoopbackParams.TargetProcessId = pid;
  params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
  PROPVARIANT activateParams = {};
  activateParams.vt = VT_BLOB;
  activateParams.blob.cbSize = sizeof(params);
  activateParams.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

  ComPtr<ActivationHandler> handler = Make<ActivationHandler>();
  ComPtr<IActivateAudioInterfaceAsyncOperation> op;
  hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &activateParams, handler.Get(), &op);
  if (FAILED(hr)) return fail("ActivateAudioInterfaceAsync", hr);
  WaitForSingleObject(handler->done, INFINITE);
  if (FAILED(handler->result)) return fail("activating process loopback", handler->result);
  ComPtr<IAudioClient> client = handler->client;

  WAVEFORMATEX format = {};
  format.wFormatTag = WAVE_FORMAT_PCM;
  format.nChannels = CHANNELS;
  format.nSamplesPerSec = RATE;
  format.wBitsPerSample = 16;
  format.nBlockAlign = BYTES_PER_FRAME;
  format.nAvgBytesPerSec = RATE * BYTES_PER_FRAME;

  const REFERENCE_TIME bufferDuration = 200000;  // 20 ms (100-ns units)
  hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                          AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                              AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                          bufferDuration, 0, &format, nullptr);
  if (FAILED(hr)) return fail("IAudioClient::Initialize", hr);

  HANDLE ready = CreateEventW(nullptr, FALSE, FALSE, nullptr);
  hr = client->SetEventHandle(ready);
  if (FAILED(hr)) return fail("SetEventHandle", hr);
  ComPtr<IAudioCaptureClient> capture;
  hr = client->GetService(IID_PPV_ARGS(&capture));
  if (FAILED(hr)) return fail("GetService(IAudioCaptureClient)", hr);
  hr = client->Start();
  if (FAILED(hr)) return fail("IAudioClient::Start", hr);
  fprintf(stderr, "movie-audio: capturing process %lu\n", (unsigned long)pid);

  // Fill gaps with silence so the receiver always gets real-time audio, even when the player
  // is paused (Windows sends nothing then).
  std::vector<BYTE> silence(RATE / 100 * BYTES_PER_FRAME, 0);  // 10 ms
  ULONGLONG started = GetTickCount64();
  ULONGLONG framesOut = 0;

  HANDLE waits[2] = {ready, target};
  for (;;) {
    DWORD w = WaitForMultipleObjects(2, waits, FALSE, 10);
    if (w == WAIT_OBJECT_0 + 1) break;  // the player closed
    UINT32 packet = 0;
    while (SUCCEEDED(capture->GetNextPacketSize(&packet)) && packet > 0) {
      BYTE* data = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      if (FAILED(capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr))) break;
      bool ok;
      if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
        std::vector<BYTE> zeros((size_t)frames * BYTES_PER_FRAME, 0);
        ok = writeAll(zeros.data(), zeros.size());
      } else {
        ok = writeAll(data, (size_t)frames * BYTES_PER_FRAME);
      }
      capture->ReleaseBuffer(frames);
      if (!ok) return 0;  // CircleWatch stopped reading
      framesOut += frames;
    }
    // Keep pace with the clock: top up with silence when Windows sent less than real time.
    ULONGLONG due = (GetTickCount64() - started) * RATE / 1000;
    if (due > framesOut + RATE / 20) {  // more than 50 ms behind
      ULONGLONG missing = due - framesOut - RATE / 50;  // leave 20 ms for packets on their way
      while (missing > 0) {
        size_t n = (size_t)(missing < RATE / 100 ? missing : RATE / 100);
        if (!writeAll(silence.data(), n * BYTES_PER_FRAME)) return 0;
        framesOut += n;
        missing -= n;
      }
    }
  }
  client->Stop();
  return 0;
}
