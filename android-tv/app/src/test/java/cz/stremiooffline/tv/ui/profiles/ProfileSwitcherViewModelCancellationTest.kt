package cz.stremiooffline.tv.ui.profiles

import cz.stremiooffline.tv.data.ProfileDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ProfileSwitcherViewModelCancellationTest {

  private val dispatcher = StandardTestDispatcher()

  @Before
  fun setUp() {
    Dispatchers.setMain(dispatcher)
  }

  @After
  fun tearDown() {
    Dispatchers.resetMain()
  }

  @Test
  fun `a cancelled profile load is not mapped to a failure`() = runTest(dispatcher) {
    val api = FakeProfileApi().apply {
      profilesError = CancellationException("cancelled")
    }
    val viewModel = ProfileSwitcherViewModel(api)

    advanceUntilIdle()

    assertNull(viewModel.loadFailure)
  }

  @Test
  fun `a cancelled removal is not mapped to an error`() = runTest(dispatcher) {
    val profile = ProfileDto("usr_1", "Jana", "none")
    val api = FakeProfileApi(listOf(profile)).apply {
      forgetError = CancellationException("cancelled")
    }
    val viewModel = ProfileSwitcherViewModel(api)
    advanceUntilIdle()

    viewModel.remove(profile)
    viewModel.confirmRemove(profile)
    advanceUntilIdle()

    assertEquals(1, api.forgetCalls.size)
    assertTrue(viewModel.step is SwitcherStep.Busy)
    assertNull(viewModel.error)
  }
}
