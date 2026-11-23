#include <jni.h>
#include <node.h>

#include <string>
#include <vector>

// 在调用线程里运行 Node，直到 Node 退出；一个进程只能调用一次。
extern "C" JNIEXPORT jint JNICALL
Java_com_chaptale_mobile_NodeHost_run(JNIEnv* env, jclass, jobjectArray input) {
  const jsize count = env->GetArrayLength(input);
  // Node 会改写 argv，并要求各参数在同一块连续内存里。
  std::string buffer;
  std::vector<size_t> offsets;
  for (jsize index = 0; index < count; ++index) {
    auto item = static_cast<jstring>(env->GetObjectArrayElement(input, index));
    const char* text = env->GetStringUTFChars(item, nullptr);
    offsets.push_back(buffer.size());
    buffer.append(text).push_back('\0');
    env->ReleaseStringUTFChars(item, text);
    env->DeleteLocalRef(item);
  }
  std::vector<char*> argv;
  for (size_t offset : offsets) argv.push_back(buffer.data() + offset);
  argv.push_back(nullptr);
  return node::Start(count, argv.data());
}
