#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>
#include <cstdlib>
#include <cstring>
#include <string>

#include "node.h"

namespace {
const char *TAG = "DAVX-NODE";
int outPipe[2];
int errPipe[2];

void *pumpOut(void *) {
  char buf[2048];
  ssize_t n;
  while ((n = read(outPipe[0], buf, sizeof(buf) - 1)) > 0) {
    if (buf[n - 1] == '\n') n--;
    buf[n] = 0;
    __android_log_write(ANDROID_LOG_INFO, TAG, buf);
  }
  return nullptr;
}

void *pumpErr(void *) {
  char buf[2048];
  ssize_t n;
  while ((n = read(errPipe[0], buf, sizeof(buf) - 1)) > 0) {
    if (buf[n - 1] == '\n') n--;
    buf[n] = 0;
    __android_log_write(ANDROID_LOG_ERROR, TAG, buf);
  }
  return nullptr;
}

void redirectOutput() {
  setvbuf(stdout, nullptr, _IONBF, 0);
  setvbuf(stderr, nullptr, _IONBF, 0);
  if (pipe(outPipe) == 0 && pipe(errPipe) == 0) {
    dup2(outPipe[1], STDOUT_FILENO);
    dup2(errPipe[1], STDERR_FILENO);
    pthread_t t1, t2;
    if (pthread_create(&t1, nullptr, pumpOut, nullptr) == 0) pthread_detach(t1);
    if (pthread_create(&t2, nullptr, pumpErr, nullptr) == 0) pthread_detach(t2);
  }
}
} // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_davx_app_NodeRuntime_startNode(JNIEnv *env, jclass, jstring scriptJ,
                                        jstring projectJ, jstring dataJ, jstring cacheJ) {
  const char *script = env->GetStringUTFChars(scriptJ, nullptr);
  const char *project = env->GetStringUTFChars(projectJ, nullptr);
  const char *data = env->GetStringUTFChars(dataJ, nullptr);
  const char *cache = env->GetStringUTFChars(cacheJ, nullptr);

  setenv("DAVX_DATA_DIR", data, 1);
  setenv("TMPDIR", cache, 1);
  setenv("HOME", data, 1);
  std::string nodePath = std::string(project) + "/node_modules";
  setenv("NODE_PATH", nodePath.c_str(), 1);

  if (chdir(project) != 0) {
    __android_log_print(ANDROID_LOG_ERROR, TAG, "chdir failed: %s", project);
  }
  redirectOutput();
  __android_log_print(ANDROID_LOG_INFO, TAG, "starting node: %s", script);

  char *argv[2];
  argv[0] = const_cast<char *>("node");
  argv[1] = const_cast<char *>(script);

  jint code = static_cast<jint>(node::Start(2, argv));
  __android_log_print(ANDROID_LOG_INFO, TAG, "node exited: %d", code);

  env->ReleaseStringUTFChars(scriptJ, script);
  env->ReleaseStringUTFChars(projectJ, project);
  env->ReleaseStringUTFChars(dataJ, data);
  env->ReleaseStringUTFChars(cacheJ, cache);

  return code;
}
